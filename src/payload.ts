/**
 * EVO（Evolution API）入站 payload 解析 —— 纯逻辑，不依赖 openclaw SDK。
 *
 * 设计原则（见需求文档 §5.1 与开发文档 §1.4）：
 * - **宽松容错**：字段缺失、类型异常、v1/v2 形态差异都不能抛异常，只能降级成"跳过 + 原因"。
 *   实际推送形态要到联调才能定稿，所以这里宁可多认几种写法。
 * - **不反推出站实例名**：EVO 的 instanceName 由 controller 通过请求头下发（见 gateway/inbound），
 *   v1 payload 里 `instance` 是对象、v2 是字符串，这里**刻意不解析它**。
 * - 事件名与号码归一规则必须与 controller 侧保持一致（`isMessageUpsertEvent` / 号码解析）。
 */

import {
  EVO_DOCUMENT_MESSAGE_TYPE,
  EVO_DOCUMENT_WITH_CAPTION_MESSAGE_TYPE,
  EVO_IMAGE_MESSAGE_TYPE,
  EVO_MEDIA_MESSAGE_TYPES,
  EVO_MESSAGE_TYPE_CONVERSATION,
  EVO_MESSAGE_TYPE_EXTENDED_TEXT,
  EVO_MESSAGE_UPSERT_EVENT_NORMALIZED,
  EVO_UNSUPPORTED_NOTICE_TYPES,
  WHATSAPP_BROADCAST_JID_SUFFIX,
  WHATSAPP_GROUP_JID_SUFFIX,
} from "./constants.js";

/** 跳过的原因（用于日志归类，便于联调时定位是哪一类没认出来） */
export type EvoSkipReason =
  | "empty_body"
  | "invalid_json"
  | "non_message_event"
  | "from_me"
  | "group_message"
  | "broadcast_message"
  | "no_sender"
  | "unsupported_payload";

/** 归一化后的文本入站消息 */
export interface EvoTextMessage {
  /** EVO 消息 ID（wamid），可能缺失，缺失时为空串 */
  wamid: string;
  /** 原始 remoteJid，仅用于日志排查 */
  remoteJid: string;
  /** 回复目标：纯数字国际格式（不含 +）或 BSUID（`MY.123…`） */
  senderNumber: string;
  /** 发送方标识来源，排查用 */
  senderKind: EvoSenderKind;
  /** 客户昵称，可能为空 */
  senderName: string;
  /** 文本正文（已 trim 判定，原样返回） */
  text: string;
  /** 秒级时间戳，取不到时为 undefined */
  timestampSeconds?: number;
}

/**
 * 发送方标识的来源。
 *
 * WhatsApp 现在会对部分用户（开了号码隐私 / 特定地区）只下发 **BSUID**
 * （业务范围用户 ID，形如 `MY.1927652005264158`）而不是手机号。
 * 2026-12-04 线上实测：这类消息因为过不了"必须是纯数字"的闸门，被当成
 * `no_sender` 静默丢弃 —— 表现为"配好 WABA 却不回复"。
 */
export type EvoSenderKind = "phone" | "bsuid";

/** 本次真正投递 AI 的媒体类别 */
export type EvoSupportedMediaKind = "image" | "document";

/**
 * 归一化后的媒体入站消息（图片 / 文档）。
 *
 * ★ 只保留**取字节所需**的字段，`media.url` 刻意不保留：
 * 实测 `imageMessage.url` 是 WhatsApp 的端到端加密地址（带 `mediaKey`/`directPath`/`fileEncSha256`），
 * 直连下载只能拿到密文；Cloud API 模式下则需要 Meta token。两种情形都走不通，
 * 留着它只会诱使后来的人去写一条注定失败的下载分支（详见媒体方案 §2.3）。
 */
export interface EvoMediaMessage {
  wamid: string;
  remoteJid: string;
  senderNumber: string;
  senderKind: EvoSenderKind;
  senderName: string;
  /** EVO 原始 messageType，仅用于日志 */
  messageType: string;
  /** 归一后的类别 */
  mediaKind: EvoSupportedMediaKind;
  /** 客户随附件附的文字，没有时为空串 */
  caption: string;
  /** 文档才有；图片一般为 undefined */
  fileName?: string;
  /** 客户端声明的 MIME；缺失时由落盘侧兜底 */
  mimetype?: string;
  /**
   * 文件字节数。⚠️ EVO 里是 protobuf Long 对象 `{low, high, unsigned}`，
   * 不是数字 —— 直接用会让"超限判断"永远为 false。
   */
  fileLengthBytes?: number;
  /** 载荷内联的 base64（只有 `webhookBase64: true` 的实例才有） */
  inlineBase64?: string;
  timestampSeconds?: number;
}

/** 已知但本次不支持的媒体（视频/语音）：回一句"暂不支持"，不静默 */
export interface EvoUnsupportedMediaMessage {
  wamid: string;
  senderNumber: string;
  senderKind: EvoSenderKind;
  senderName: string;
  messageType: string;
}

export type EvoParseResult =
  | { kind: "text"; message: EvoTextMessage }
  | { kind: "media"; message: EvoMediaMessage }
  | { kind: "unsupported_media"; message: EvoUnsupportedMediaMessage }
  | { kind: "skip"; reason: EvoSkipReason; wamid?: string };

/**
 * 需要交给 agent 的入站消息（= 解析结果里排除 `skip`）。
 *
 * 用判别联合而不是"可选字段堆在一个对象里"：视频/语音没有正文、媒体没有 `text`，
 * 用 kind 收窄后各分支只能访问自己真实拥有的字段，编译期就能挡住误用。
 */
export type EvoIncomingMessage = Exclude<EvoParseResult, { kind: "skip" }>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.trim() === "" ? undefined : value;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * 事件名归一：小写化 + 把 `_`、`-` 统一成 `.`。
 * 与 controller 侧 `isMessageUpsertEvent` 的实现逐字对应：
 * v1 的 `MESSAGES_UPSERT` 与 v2 的 `messages.upsert` 都归一到 `messages.upsert`。
 */
export function normalizeEvoEventName(event: unknown): string {
  if (typeof event !== "string") {
    return "";
  }
  return event.trim().toLowerCase().replace(/[_-]/g, ".");
}

/** 是否为「收到新消息」事件 */
export function isMessageUpsertEvent(event: unknown): boolean {
  return normalizeEvoEventName(event) === EVO_MESSAGE_UPSERT_EVENT_NORMALIZED;
}

/**
 * remoteJid → 纯数字国际号码。
 * `8613800138000@s.whatsapp.net`    → `8613800138000`
 * `8613800138000:12@s.whatsapp.net` → `8613800138000`（截掉设备位）
 */
export function normalizeWhatsAppNumber(remoteJid: string): string {
  const beforeAt = remoteJid.split("@")[0] ?? "";
  const beforeDevice = beforeAt.split(":")[0] ?? "";
  return beforeDevice.trim();
}

/** 是否为纯数字（EVO 出站的 number 要求纯数字、不含 +） */
export function isPureNumber(value: string): boolean {
  return /^\d+$/.test(value);
}

/**
 * 是否为 BSUID（业务范围用户 ID）：`<两位国家码>.<数字>`，如 `MY.1927652005264158`。
 *
 * 注意**不能**把它当手机号处理：去掉前缀后剩下的数字不是号码，
 * 原样回传给 Meta 才是正确收件标识。
 */
export function isBsUserId(value: string): boolean {
  return /^[A-Z]{2}\.\d{6,}$/.test(value);
}

/** 可作为回复目标的标识：手机号或 BSUID */
export function isEvoRecipientId(value: string): boolean {
  return isPureNumber(value) || isBsUserId(value);
}

/** messageType 是否属于"媒体类（v1 不投递，只记日志）" */
export function isMediaMessageType(messageType: string): boolean {
  return (EVO_MEDIA_MESSAGE_TYPES as readonly string[]).includes(messageType);
}

/**
 * 把 `fileLength` 解成字节数。
 *
 * 支持三种形态（实测都出现过）：
 *   - `78705`                              —— 直接是数字
 *   - `{ low: 78705, high: 0 }`            —— protobuf Long（**实测 EVO 2.4.0 就是这种**）
 *   - `"78705"`                            —— 字符串化数字
 *
 * ⚠️ 不要用 `Number(value)` 粗暴转换：对象会变成 `NaN`，而 `NaN > limit` 恒为 false，
 * 结果是"超限判断永远不成立"，大文件静默进内存。
 */
export function parseFileLengthBytes(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value === "string") {
    return /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined;
  }
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }
  const low = typeof record["low"] === "number" ? record["low"] : undefined;
  if (low === undefined) {
    return undefined;
  }
  const high = typeof record["high"] === "number" ? record["high"] : 0;
  const total = high * 2 ** 32 + low;
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

/** 内联 base64 的最小长度门槛：低于这个长度基本是误命中的标志位，不是文件 */
const MIN_INLINE_BASE64_LENGTH = 64;

/**
 * 在载荷里找内联 base64。
 *
 * ⚠️ **宽表式查找而不是写死路径**：EVO 各小版本把 `base64` 挂在 `data` / `data.message` /
 * `data.message.<类型>` 三处之一都出现过。找不到就返回 undefined，让调用方回查
 * `getBase64FromMediaMessage`——那是主路径，这里只当白捡的优化。
 */
export function findInlineMediaBase64(params: {
  data: Record<string, unknown> | undefined;
  message: Record<string, unknown> | undefined;
  mediaNode: Record<string, unknown> | undefined;
}): string | undefined {
  const candidates = [
    params.data?.["base64"],
    params.message?.["base64"],
    params.mediaNode?.["base64"],
    asRecord(asRecord(params.mediaNode)?.["message"])?.["base64"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length >= MIN_INLINE_BASE64_LENGTH) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * 取出真正承载媒体的那一层节点。
 *
 * `documentWithCaptionMessage` 会多包一层：`{ message: { documentMessage: {...} } }`，
 * 直接读 `caption` 只会拿到 undefined。
 */
function extractMediaNode(
  message: Record<string, unknown> | undefined,
  messageType: string,
): Record<string, unknown> | undefined {
  const holder = asRecord(message?.[messageType]);
  if (holder === undefined) {
    return undefined;
  }
  if (messageType !== EVO_DOCUMENT_WITH_CAPTION_MESSAGE_TYPE) {
    return holder;
  }
  const inner = asRecord(holder["message"]);
  return asRecord(inner?.[EVO_DOCUMENT_MESSAGE_TYPE]) ?? inner ?? holder;
}

/** EVO messageType → 本次支持的媒体类别（不支持返回 undefined） */
export function resolveSupportedMediaKind(messageType: string): EvoSupportedMediaKind | undefined {
  if (messageType === EVO_IMAGE_MESSAGE_TYPE) {
    return "image";
  }
  if (
    messageType === EVO_DOCUMENT_MESSAGE_TYPE ||
    messageType === EVO_DOCUMENT_WITH_CAPTION_MESSAGE_TYPE
  ) {
    return "document";
  }
  return undefined;
}

/**
 * 推断消息类型。
 * 优先用 payload 声明的 `data.messageType`；缺失时按 `data.message` 里出现的键回退推断。
 */
export function resolveMessageType(
  data: Record<string, unknown> | undefined,
  message: Record<string, unknown> | undefined,
): string {
  const declared = asString(data?.["messageType"]);
  if (declared !== undefined && declared.trim() !== "") {
    return declared;
  }
  if (message === undefined) {
    return "";
  }
  if (message[EVO_MESSAGE_TYPE_CONVERSATION] !== undefined) {
    return EVO_MESSAGE_TYPE_CONVERSATION;
  }
  if (message[EVO_MESSAGE_TYPE_EXTENDED_TEXT] !== undefined) {
    return EVO_MESSAGE_TYPE_EXTENDED_TEXT;
  }
  for (const type of EVO_MEDIA_MESSAGE_TYPES) {
    if (message[type] !== undefined) {
      return type;
    }
  }
  return "";
}

/** 取文本：优先 `message.conversation`，为空则退回 `message.extendedTextMessage.text` */
export function extractText(message: Record<string, unknown> | undefined): string | undefined {
  if (message === undefined) {
    return undefined;
  }
  const conversation = asNonEmptyString(message[EVO_MESSAGE_TYPE_CONVERSATION]);
  if (conversation !== undefined) {
    return conversation;
  }
  const extended = asRecord(message[EVO_MESSAGE_TYPE_EXTENDED_TEXT]);
  return asNonEmptyString(extended?.["text"]);
}

/**
 * 取时间戳并归一为秒。
 * v1/v2 可能给数字（秒或毫秒），也可能给 `{low, high}` 形式，取不到返回 undefined。
 */
export function extractTimestampSeconds(value: unknown): number | undefined {
  let raw: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    raw = value;
  } else {
    const low = asRecord(value)?.["low"];
    if (typeof low === "number" && Number.isFinite(low)) {
      raw = low;
    }
  }
  if (raw === undefined || raw <= 0) {
    return undefined;
  }
  // > 1e11 视为毫秒（2026 年的秒级时间戳约 1.7e9）
  return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function toUtf8(rawBody: string | Uint8Array): string {
  return typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8");
}

function skip(reason: EvoSkipReason, wamid?: string): EvoParseResult {
  return wamid === undefined ? { kind: "skip", reason } : { kind: "skip", reason, wamid };
}

/**
 * 解析 EVO 入站 payload（controller 转发的原始字节，未做任何改写）。
 *
 * 返回 `skip` 是**正常路径**而非错误：回执/连接状态事件、自己发的消息、群消息、
 * 媒体消息（v1 不投递）都会走到这里，调用方只记日志即可。
 */
export function parseEvoWebhook(rawBody: string | Uint8Array | undefined | null): EvoParseResult {
  if (rawBody === undefined || rawBody === null) {
    return skip("empty_body");
  }
  const text = toUtf8(rawBody);
  if (text.trim() === "") {
    return skip("empty_body");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return skip("invalid_json");
  }

  const root = asRecord(payload);
  if (root === undefined) {
    return skip("invalid_json");
  }

  // 事件过滤（controller 入口已拦一层，这里是防御性冗余）
  if (!isMessageUpsertEvent(root["event"])) {
    return skip("non_message_event");
  }

  const data = asRecord(root["data"]);
  const key = asRecord(data?.["key"]);
  const wamid = asString(key?.["id"]);
  const remoteJid = asString(key?.["remoteJid"]);

  if (key?.["fromMe"] === true) {
    return skip("from_me", wamid);
  }
  if (remoteJid === undefined || remoteJid.trim() === "") {
    return skip("no_sender", wamid);
  }
  if (remoteJid.endsWith(WHATSAPP_GROUP_JID_SUFFIX)) {
    return skip("group_message", wamid);
  }
  if (remoteJid.endsWith(WHATSAPP_BROADCAST_JID_SUFFIX)) {
    return skip("broadcast_message", wamid);
  }

  const senderNumber = normalizeWhatsAppNumber(remoteJid);
  if (!isEvoRecipientId(senderNumber)) {
    return skip("no_sender", wamid);
  }
  const senderKind: EvoSenderKind = isBsUserId(senderNumber) ? "bsuid" : "phone";

  const message = asRecord(data?.["message"]);
  const messageType = resolveMessageType(data, message);
  const timestampSeconds = extractTimestampSeconds(data?.["messageTimestamp"]);
  const senderName = asString(data?.["pushName"]) ?? "";

  if (isMediaMessageType(messageType)) {
    const mediaKind = resolveSupportedMediaKind(messageType);
    if (mediaKind === undefined) {
      if ((EVO_UNSUPPORTED_NOTICE_TYPES as readonly string[]).includes(messageType)) {
        // 视频/语音：本次不做，但**必须回一句话**，不能像 v1 那样静默（媒体方案 §1.2）
        return {
          kind: "unsupported_media",
          message: {
            wamid: wamid ?? "",
            senderNumber,
            senderKind,
            senderName,
            messageType,
          },
        };
      }
      // 贴纸 / 位置 / 名片 / 表情回应：不是"文件"，维持跳过语义
      return skip("unsupported_payload", wamid);
    }

    const mediaNode = extractMediaNode(message, messageType);
    const fileName = asString(mediaNode?.["fileName"]) ?? asString(mediaNode?.["title"]);
    const mimetype = asString(mediaNode?.["mimetype"]);
    const fileLengthBytes = parseFileLengthBytes(mediaNode?.["fileLength"]);
    const inlineBase64 = findInlineMediaBase64({ data, message, mediaNode });
    const caption = asString(mediaNode?.["caption"])?.trim() ?? "";

    return {
      kind: "media",
      message: {
        wamid: wamid ?? "",
        remoteJid,
        senderNumber,
        senderKind,
        senderName,
        messageType,
        mediaKind,
        caption,
        ...(fileName === undefined ? {} : { fileName }),
        ...(mimetype === undefined ? {} : { mimetype }),
        ...(fileLengthBytes === undefined ? {} : { fileLengthBytes }),
        ...(inlineBase64 === undefined ? {} : { inlineBase64 }),
        ...(timestampSeconds === undefined ? {} : { timestampSeconds }),
      },
    };
  }

  const body = extractText(message);
  if (body === undefined) {
    return skip("unsupported_payload", wamid);
  }

  return {
    kind: "text",
    message: {
      wamid: wamid ?? "",
      remoteJid,
      senderNumber,
      senderKind,
      senderName,
      text: body,
      ...(timestampSeconds === undefined ? {} : { timestampSeconds }),
    },
  };
}
