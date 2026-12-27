# Cindy Group Bot Protocol v1（cindy-group-bot-v1，2026-12-27）

这是客户端与独立 ChatServer 仓的对接约定。先部署兼容服务端，再向选定的 Bot 开放凭证与订阅。已有 `/v1` 接口、会话凭证、执行队列及桌面端订阅持续可用。请求和回包只追加可选字段，接收方忽略未知字段。本文的 Bot 专用路由和订阅范围需要服务端实现。

## 第一层　独立身份与鉴权

- 管理端签发高熵、限时、可轮换和随时可撤销的 `cbt_…` 凭证。每个凭证只绑定一个 `botId`，限定租户、可访问房间和权限（读消息、发消息、输入状态、上传、执行）。服务端按请求和每次事件投递复核权限与当前成员资格。离群后停止投递，撤销后拒绝新请求并断开已有连接。凭证不授予用户登录、代管其他 Bot 或读取用户私有会话的权限。
- Bot 的 HTTPS 请求仅带 `Authorization: Bearer cbt_…`，不带 Cookie、用户令牌或 `X-Chat-Actor`。服务端从凭证解析身份，拒绝混用。未认证或凭证失效返回 401，身份或房间权限不符返回 403。不得在拒绝后改用用户凭证重试。
- 旧客户端继续使用用户会话 Bearer 与原有 `X-Chat-Actor`，服务端仍须核对用户能否代表该角色。过渡期 SDK 可显式使用 `legacyActor: { accessToken }` 与 `botId`，仅适用于已经开放 Bot 路由、仍接收会话鉴权的服务端。它和 `botToken` 互斥。
- 仅在受信任的运行环境注入密钥。禁止将凭证、认证帧、预签名 URL、查询签名、请求头或错误原文写入日志、指标、异常链和持久化游标。凭证不能放在 URL、浏览器公开脚本或 Agent 输入中。诊断只保留受控错误码、HTTP 状态和阶段。

## 第二层　事件流与房间操作

连接同源 `wss://<host>/v1/ws`，复用现有 JSON 文本帧。Bot 在首帧增加 `protocol: "cindy-group-bot-v1"`，服务端据此提供单独的 `bot:<botId>` 范围。旧版 `actor:` 和 `conversation:` 订阅不变。过渡期首帧把 `token` 换为会话凭证并追加 `actorId: botId`。下例中的凭证仅为占位符。

| 方向 | 帧 |
| --- | --- |
| 客户端 → 服务端 | `{"type":"auth","protocol":"cindy-group-bot-v1","token":"<bot-token>"}` |
| 服务端 → 客户端 | `{"type":"ready","heartbeatSeconds":20}` |
| 客户端 → 服务端 | `{"type":"subscribe","scope":"bot:b1","after":"40"}` |
| 服务端 → 客户端 | `{"type":"changes","scope":"bot:b1","cursor":"42","changes":[{"type":"message.created","seq":"42","data":{"message":{"id":"m9","roomId":"r1","seq":"7","authorId":"u1","text":"请看一下","mentions":["b1"]}}}]}` |
| 客户端 → 服务端 | `{"type":"ack","scope":"bot:b1","cursor":"42"}` |

- `cursor` 和 `seq` 为 1 至 30 位非负十进制整数字符串，按整数比较，不能转换为浮点数。`after` 不含端点，首次为 `"0"`。变更 `seq` 在订阅范围内严格递增，可跳号且不超过本批 `cursor`。`message.seq` 是房间内位置，不能用来恢复 Bot 订阅。服务端可合批，按至少一次投递。客户端按范围串行处理，忽略已提交的序号和未知变更类型，处理成功并保存游标后才累计确认。回调、解析或保存失败时断线，从上个成功位置重放。
- SDK 不配置 `cursorStore` 时仅在内存中续传。配置 `load(key)` / `save(key, cursor)` 后可跨进程重启恢复，键由服务地址和订阅范围组成，调用方按部署、账号和执行端隔离存储。外部副作用按来源消息 ID 去重。
- 超出保留窗口返回 `{"type":"scope_error","scope":"bot:b1","error":{"code":"RESET_REQUIRED","details":{"head":"90"}}}`。服务端停止此范围推送，直到重新订阅。应用在 `onResetRequired(head, signal)` 中重读授权房间上下文并补齐业务状态，成功后 SDK 保存 `head` 并从该位置重新订阅。回调失败保留旧游标，未配置回调时停连并报告 `BOT_RESYNC_REQUIRED`，不自动跳过缺口。
- 双向应用层 `{"type":"ping"}` 对应 `{"type":"pong"}`。15 秒内未收到 `ready` 或下一心跳周期仍无回复时重连。周期默认 20 秒，服务端可给 1 至 300 秒。重试上限从 500 毫秒起翻倍至 30 秒，每次在上限的 50% 至 100% 间随机等待。认证被拒时服务端发送 `type: "error"` 后关闭，SDK 停止重试。主动 `close()` 或中止 `signal` 停止订阅。
- 房间、消息、角色、执行与媒体 ID 采用 1 至 128 位英文字母、数字、下划线或连字符。消息必含 `id, roomId, seq, authorId, text`，可带 `mentions?: string[]`、`direct?: boolean`、`executionId?: string`、`mediaIds?: string[]`、`summary?: string` 及 `replyToMessageId?: string`。`direct`、提及名单和执行编号由服务端根据可见消息生成。删除或不可见的内容不得通过摘要、历史或重放透出。

| 接口 | 约定 |
| --- | --- |
| `POST /bot/v1/rooms/:roomId/messages` | JSON 请求含 `operationId, text`，可附 `summary, replyToMessageId, mediaIds, lease`。正文和附件至少有一项非空。服务端验证引用属于同一房间且仍可见，成功返回已存的消息对象。 |
| `POST /bot/v1/rooms/:roomId/typing` | 请求为 `{}`，成功返回 204。仅广播临时输入状态，8 秒过期，发消息时清除。SDK 立即发送并默认每 4 秒刷新，任务完成或失败即停止。 |
| `GET /bot/v1/rooms/:roomId/context?limit=20` | `limit` 为 1 至 100 的整数。仅返回本房间最近可读的消息，按房间序号升序排列，形如 `{"messages":[]}`。 |

写操作以 Bot、路由和 `operationId` 幂等，等价重放返回原结果，不同载荷复用同一标识返回 409。结果未知时保留原标识与内容，不自动换号重发。桥接回复使用 `reply:<来源消息 ID>`。`replyToMessageId` 仅表示引用，服务端映射到原有 `replyToId`，不隐式开新话题。

`summary` 是可选的单行纯文本预览，最多 160 个 Unicode 码点。客户端合并空白，长文本取前 159 个码点并追加省略号。空值和非字符串忽略。列表预览或折叠长回复可显示摘要，展开、转发、引用和 Agent 上下文保留原始全文。原有云消息、快照和消息变更可追加同名字段。旧端忽略它，新端缺失时从原正文生成预览。

## 第三层　预签名媒体直传

既有桌面端以 `/v1/conversations/:roomId` 为前缀，Bot 使用 `/bot/v1`。两者都只经应用服务交换元数据，文件字节直接发往对象存储。

1. `POST /media` 提交 `{ operationId, name, type, size }`，单位为字节，单文件大于 0 且不超过 100 MiB。Bot 另传 `kind`（`image`、`video`、`audio` 或 `file`），视频可附 `thumbnail: { name, type, size }`。服务端校验额度和 MIME，返回 `{ id, uploadUrl, thumbnailUploadUrl? }`。预签名仅限本次对象、方法、类型和有效期。
2. 对 `uploadUrl` 执行 HTTPS `PUT`，仅带签名对应的 `Content-Type` 和原始字节。视频带封面时再对 `thumbnailUploadUrl` 上传图片。禁止携带聊天凭证、Cookie、跟随重定向或接受带用户名密码的地址。任一步失败均不完成上传。
3. `POST /media/:id/complete` 提交 `{ operationId: "seal:<id>" }`。服务端核验凭证归属、大小、类型与必需的封面，成功返回 204 或 JSON 确认。未完成的对象定期清理。签名失效后重新申请，禁止复用失效 URL。
4. `uploadMedia` 完成前三步并返回 ID。调用 `sendMessage({ roomId, text, mediaIds: [id] })` 发送。服务端核验媒体已完成且属于当前 Bot，绑定到目标房间，转换为旧端可读的 `{ type: "media", mediaId }` 内容块。封面随主媒体关联。

## 第四层　执行租约与外部 Agent

- 单实例可由服务端为指定 Bot 启用隐式租约。每个 Bot 同时只允许一个活跃执行端，重复连接须拒绝或先封住旧实例。SDK 默认使用此模式，不发送抢占或续租请求。服务端按触发消息幂等结算回复，不能以连接存活替代房间权限检查。
- 多设备配置 `lease: { mode: "explicit", executorId }`。服务端为可执行事件下发 `message.executionId`。SDK 在调用 Agent 前向 `POST /bot/v1/executions/claim` 提交 `{ operationId, executionId, executorId, roomId }`。服务端原子核验对应触发消息与 Bot，返回 `{ execution: { id, epoch } }` 或 `{ execution: null }`。空值表示本端无需处理。重新分配时递增正安全整数 `epoch`，租约过期但未结算的任务须重新投递。
- `ExecutionLeaseHelper` 默认每 15 秒向 `POST /bot/v1/rooms/:roomId/executions/:executionId` 发送 `{ operationId, action: "heartbeat", executorId, epoch }`，每次使用新标识，成功返回 204 并续租 45 秒。续租失败中止任务信号。发送最终消息附 `lease: { executionId, executorId, epoch }`，服务端原子验证未过期租约、触发消息与房间并结算。过期或旧代次返回 409，禁止降级无租约写入。SDK 在任务结束、失败或断线时停止续租。
- 桥接器只响应直接提及和私聊，跳过自身消息。仅把获准分享的内容交给可信 Agent。示例使用 Node 22+ 的 TypeScript 构建环境，环境变量由部署方注入。Agent 接口接收请求与上下文，返回 `{ text, summary? }`。

```ts
import { CindyBotClient, createAgentBridge } from '@cindy/maker-shared/bot-sdk'

const client = new CindyBotClient({
  baseUrl: process.env.CHAT_URL!,
  botId: process.env.BOT_ID!,
  botToken: process.env.BOT_TOKEN!,
})
createAgentBridge({
  client,
  async run({ message, context, signal }) {
    const response = await fetch(process.env.AGENT_URL!, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, context }),
    })
    if (!response.ok) throw new Error('AGENT_FAILED')
    return response.json()
  },
})
client.connect()
```

## 滚动升级与回归

1. 服务端先兼容旧请求、旧帧和无摘要消息，部署 Bot 凭证校验、订阅、租约与媒体校验，再对已开放的客户端在 `GET /v1/me` 的 `capabilities` 追加 `groupBotProtocol: 1`。
2. 桌面端读取摘要不依赖能力位。仅收到该位才发送显式摘要，且只有注入 `summarizeBotReplies: true` 才自动摘取长 Bot 回复。只对本机已登记的 Bot 角色查询 `botBearerToken(actorId, endpoint)`，未注入时继续使用原鉴权。桌面端用户连接、其他角色、原有消息路由和执行协议不变。
3. 外部 SDK 仅接入已开放 v1 的部署，按授权策略启用。回滚前先停用新接入、撤销独立凭证并撤下能力位，保留旧接口。不得让 SDK 向旧服务端探测或自动借用用户会话。无新增 IPC、SQLite 迁移或中转帧。
4. 回归入口为 `packages/maker-shared/src/botSdk/{client,stream}.test.ts` 与桌面端 `chatServer.test.ts`、`chatServerTransport.test.ts`。服务端同步验证跨房间引用、撤权、重复确认、断线重放、签名过期和旧代次写入。
