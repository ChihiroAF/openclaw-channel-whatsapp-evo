/**
 * 冻结契约常量。
 *
 * ⚠️ 这里的每一个值都与 `openclaw-controller` 侧的
 * `internal/logic/channel/wabawebhooklogic.go`（转发路径、`X-Evo-Instance` 头、事件名判定）
 * 以及 `docs/AvatarClaw-WABA-EVO-开发文档.md` 逐字对应。
 * 改任何一个都要两边同步，否则表现是"配置写进去了却不工作"且没有任何报错。
 */

/** openclaw.json 的 channels.<id> / package.json 的 openclaw.channel.id */
export const WABA_EVO_CHANNEL_ID = "whatsapp-evo";

/** 渠道展示信息（与 package.json 的 openclaw.channel 保持一致） */
export const WABA_EVO_CHANNEL_META = {
  id: WABA_EVO_CHANNEL_ID,
  label: "WhatsApp (via EVO)",
  selectionLabel: "WhatsApp (via EVO)",
  docsPath: "/channels/whatsapp-evo",
  docsLabel: "whatsapp-evo",
  blurb:
    "WhatsApp through the EVO platform (Evolution API): EVO handles Meta verification, dedupe and delivery; this plugin answers customer messages with the agent.",
  order: 77,
} as const;

/**
 * 实例内注册的入站路由。
 * controller 会把 EVO 的事件**原样**转发到这里（见 controller 侧 `WabaPluginWebhookPath`）。
 *
 * ⚠️ 路径里的 `whatsapp-evo` 与**渠道 id** 保持同一个词：本仓库不再出现 `waba-evo`
 * （`waba` 只作为功能命名空间出现在 controller 对 EVO 的公开回调路径 `/api/v1/waba/webhook/…` 与项目文档名里）。
 */
export const DEFAULT_WEBHOOK_PATH = "/whatsapp-evo/webhook";

/** controller 转发时下发的出站实例名请求头（EVO 的 instanceName） */
export const EVO_INSTANCE_HEADER = "x-evo-instance";

/**
 * 入站 body 上限，与 controller 侧对齐（32MB）。
 *
 * ⚠️ 为什么是 32MB 而不是 1MB：EVO 实例若开了 `webhookBase64`，媒体会以 base64 **内联**在
 * webhook body 里（2MB 图片 ⇒ body ≈ 2.7MB）。两侧上限必须一致：
 * controller 在 `desc/openclaw.api` 的 `/api` 组写了 `maxBytes: 33554432`。
 * 业务侧真正的文件上限是 `channels.whatsapp-evo.mediaMaxMb`（默认 20MB），比它小，所以先命中业务闸门。
 */
export const MAX_WEBHOOK_BODY_BYTES = 32 * 1024 * 1024;

/** 出站 EVO 请求超时 */
export const EVO_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 取媒体字节的专用超时。
 *
 * 比普通请求长：`getBase64FromMediaMessage` 要由 EVO 解密并回传整份文件，
 * 20MB 文档在慢链路上很容易超过 15s。**只用于取媒体这一条链路**，不动全局超时。
 */
export const EVO_MEDIA_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 媒体业务上限的默认值（MB）。可被 `channels.whatsapp-evo.mediaMaxMb` 覆盖。
 *
 * ⚠️ 命名与核心生态保持一致：核心用的是 `agents.defaults.mediaMaxMb`（小写 b，
 * 见 openclaw `src/channels/plugins/media-limits.ts`）。不要写成 `mediaMaxMB`。
 */
export const DEFAULT_MEDIA_MAX_MB = 20;

/** 媒体上限允许的配置范围（MB），越界视为配置错误而不是静默 clamp */
export const MEDIA_MAX_MB_MIN = 1;
export const MEDIA_MAX_MB_MAX = 100;

/** WhatsApp 自身的硬上限：图片 5MB、文档 100MB（音频/视频本次不做） */
export const WHATSAPP_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const WHATSAPP_DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * 出站余量系数：base64 会膨胀约 33%，出站再按 0.75 收一道，
 * 避免"业务上限刚好等于 EVO 的 body 上限"时被对端 413。
 */
export const OUTBOUND_MEDIA_SAFETY_RATIO = 0.75;

/** 本次支持的媒体类型（入站解析用） */
export const EVO_IMAGE_MESSAGE_TYPE = "imageMessage";
export const EVO_DOCUMENT_MESSAGE_TYPE = "documentMessage";
export const EVO_DOCUMENT_WITH_CAPTION_MESSAGE_TYPE = "documentWithCaptionMessage";

/** 已知但本次不支持的媒体类型 → 给客户一句"暂不支持"，而不是静默 */
export const EVO_UNSUPPORTED_NOTICE_TYPES = ["videoMessage", "audioMessage"] as const;

/**
 * 喂给 agent 的正文占位文案。
 *
 * 为什么不给空 body：部分模型会把"本轮没有正文"当成没有内容，回复质量不稳；
 * 而且会话历史里一片空白，事后排查也看不出客户当时发了什么。
 */
export const MEDIA_PLACEHOLDER_IMAGE = "客户发来一张图片";
export const MEDIA_PLACEHOLDER_DOCUMENT = "客户发来一个文档";
export const MEDIA_PLACEHOLDER_VIDEO = "客户发来一段视频（暂不支持读取视频）";
export const MEDIA_PLACEHOLDER_AUDIO = "客户发来一条语音（暂不支持读取语音）";

/** 媒体取不到时追加给 agent 的说明（让它据实回复，而不是假装看过） */
export const MEDIA_FETCH_FAILED_NOTICE = "（附件内容无法读取，请如实告知客户并建议其重发或改用文字描述）";
/** 超过大小上限时追加的说明 */
export const MEDIA_TOO_LARGE_NOTICE = "（附件超过大小上限，未读取内容，请如实告知客户）";

/** WhatsApp 私聊 JID 后缀 */
export const WHATSAPP_USER_JID_SUFFIX = "@s.whatsapp.net";
/** 群聊 JID 后缀（v1 直接丢弃群消息） */
export const WHATSAPP_GROUP_JID_SUFFIX = "@g.us";
/** 广播/状态 JID 后缀（"status@broadcast"），不投递 */
export const WHATSAPP_BROADCAST_JID_SUFFIX = "@broadcast";

/**
 * 客户号码（E.164 纯数字、不含 `+`）的位数区间 —— **单一定义**，用它构建号码形状判据。
 *
 * **作用域**：只用于**目标串解析阶段**判定"这是不是一个 WhatsApp 号码"
 * （`channel.ts` 的 `normalizeWabaEvoTarget`，同时是 `looksLikeId` 与出站会话路由的判据）。
 *
 * ⚠️ **刻意不用在 `evo-client.ts` 的 `toEvoNumber`**：那一步是"已确定是号码之后的最后清理"，
 * 而且群 JID（`…-123456@g.us`）的号码段本身也是纯数字、位数会超过上限 —— 靠位数拦不住群 JID
 * （群消息由 `payload.ts` 在更早一步丢弃，见 `evo-client.test.ts` 的对应断言）。
 * 把定义收在这里、并在 `toEvoNumber` 处交叉引用，是为了避免"改一处忘另一处"。
 */
export const WHATSAPP_NUMBER_MIN_DIGITS = 10;
export const WHATSAPP_NUMBER_MAX_DIGITS = 15;

/**
 * EVO 侧「收到新消息」事件名。
 * ⚠️ Evolution API v1 用 `MESSAGES_UPSERT`，v2 用 `messages.upsert`；
 * 实测 (2026-09-22) 平台为 2.4.0，但**订阅接口 `/webhook/set` 仍收大写写法**，
 * 而 payload 里的 `event` 字段两种都可能出现 ⇒ 判定必须归一后再比（见 `isMessageUpsertEvent`）。
 */
export const EVO_MESSAGE_UPSERT_EVENT_NORMALIZED = "messages.upsert";

/** v1 缺省消息类型：纯文本 */
export const EVO_MESSAGE_TYPE_CONVERSATION = "conversation";
export const EVO_MESSAGE_TYPE_EXTENDED_TEXT = "extendedTextMessage";

/**
 * 名字里带 Message 的「非文本」类型全表。
 *
 * 用途仅是**识别出这是媒体类消息**（不是文本、不必尝试取正文）；具体怎么处理要看
 * `EVO_IMAGE_MESSAGE_TYPE` / `EVO_DOCUMENT_*` / `EVO_UNSUPPORTED_NOTICE_TYPES`：
 * 图片与文档投递 AI，视频与音频回"暂不支持"，贴纸/位置/名片等仍然跳过。
 */
export const EVO_MEDIA_MESSAGE_TYPES = [
  "imageMessage",
  "audioMessage",
  "videoMessage",
  "documentMessage",
  "documentWithCaptionMessage",
  "stickerMessage",
  "contactMessage",
  "locationMessage",
  "reactionMessage",
  "protocolMessage",
] as const;

/**
 * 字节损坏/类型不符时追加给 agent 的说明。
 *
 * ⚠️ 这条必须存在：坏图一旦进了会话历史，模型每轮都会 400
 * （`You have uploaded an invalid image`），该会话**永久不可用**。
 * 所以我们在落盘前就拦住，并让 AI 明确告诉客户"重发一次"。
 */
export const MEDIA_CORRUPT_NOTICE =
  "（附件已损坏或与实际类型不符，无法读取，请如实告知客户并建议其重新发送）";

/**
 * 模型/agent 处理失败时回给客户的兜底文案。
 *
 * 为什么必须有：2026-12-02 实测，模型返回 400 时**客户那边一片安静**，
 * 比报错更糟——客户会以为消息没发出去而反复重发，把会话越堆越乱。
 */
export const USER_FACING_TURN_ERROR_NOTICE = "抱歉，刚才处理这条消息时出了点问题，麻烦稍后再试一次 🙏";
