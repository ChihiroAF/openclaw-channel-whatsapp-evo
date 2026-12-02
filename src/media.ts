/**
 * 入站媒体取字节与落盘 —— **纯逻辑**（不 import openclaw SDK），可离线单测。
 *
 * 为什么把"落盘"做成注入的回调：SDK 的 `saveMediaBuffer` 属于宿主能力，一旦在本文件
 * 直接 import，这个模块就没法进 `tsconfig.pure.json` 的离线测试集 —— 而媒体链路上
 * 最容易出错的恰恰是"取字节的三级降级"和"大小闸门"，那些必须能离线测。
 *
 * ★ 取字节只有两条路（媒体方案 §3.2，已按实测证据修正）：
 *   ① 载荷里自带 base64（`webhookBase64: true` 的实例才有）→ 0 次额外请求
 *   ② `POST /chat/getBase64FromMediaMessage` → 主路径
 * 不存在"直连 media.url 下载"这条路：实测该 url 是端到端加密地址（带 mediaKey），
 * 直连只能拿到密文（详见 payload.ts 里 EvoMediaMessage 的注释）。
 *
 * ★ 大小闸门在三处生效，缺一处就会把大文件塞进内存：
 *   1. 下载前用 `fileLength`（EVO 会给，且不用下载就能判）
 *   2. 下载后（EVO 没给 fileLength 时兜底）
 *   3. 落盘时（把 maxBytes 传给 SDK，双保险）
 */
import type { ChannelLogger } from "./logger.js";
import {
  EVO_MEDIA_REQUEST_TIMEOUT_MS,
  MEDIA_CORRUPT_NOTICE,
  MEDIA_FETCH_FAILED_NOTICE,
  MEDIA_PLACEHOLDER_DOCUMENT,
  MEDIA_PLACEHOLDER_IMAGE,
  MEDIA_TOO_LARGE_NOTICE,
  OUTBOUND_MEDIA_SAFETY_RATIO,
  WHATSAPP_DOCUMENT_MAX_BYTES,
  WHATSAPP_IMAGE_MAX_BYTES,
} from "./constants.js";
import { EvoClient, EvoClientError } from "./evo-client.js";
import type { EvoMediaMessage, EvoSupportedMediaKind } from "./payload.js";

/** 落盘回调（生产环境由 SDK 的 `saveMediaBuffer` 提供） */
export type SaveMediaFn = (params: {
  buffer: Buffer;
  contentType: string;
  subdir: string;
  maxBytes: number;
  originalFilename?: string;
}) => Promise<{ path: string; size: number; contentType?: string }>;

/**
 * 媒体失败的可对客解释原因。
 * `corrupt` 是 2026-12-02 补的：坏字节一旦进了会话历史，之后每一轮都会被模型拒
 * （`You have uploaded an invalid image`），整个会话永久失效 —— 所以必须在**落盘前**拦住。
 */
export type MediaFailureReason = "too-large" | "fetch-failed" | "corrupt";

export type MaterializeInboundMediaResult =
  | {
      ok: true;
      path: string;
      size: number;
      contentType: string;
      /** 字节来自哪条路，用于日志诊断 */
      source: "inline" | "evo";
    }
  | {
      ok: false;
      reason: MediaFailureReason;
      /** 只进日志，不对外 */
      detail: string;
    };

/**
 * 该类别的**实际**大小上限（字节）= min(WhatsApp 自身限制, 业务配置)。
 *
 * ⚠️ 图片配 20MB 也不会变成 20MB —— WhatsApp 侧就是 5MB。这一点必须写清楚，
 * 否则运维会误判成"配了没生效"。
 */
export function resolveMediaLimitBytes(
  kind: EvoSupportedMediaKind,
  mediaMaxMb: number,
): number {
  const configured = mediaMaxMb * 1024 * 1024;
  const platformCap =
    kind === "image" ? WHATSAPP_IMAGE_MAX_BYTES : WHATSAPP_DOCUMENT_MAX_BYTES;
  return Math.min(configured, platformCap);
}

/**
 * 出站上限：在上限基础上按 0.75 收缩。
 *
 * base64 会膨胀约 33%，如果业务上限刚好等于 EVO 的 body 上限，出站必然被对端 413；
 * 收一道保险比事后调参便宜。
 */
export function resolveOutboundMediaLimitBytes(
  kind: EvoSupportedMediaKind,
  mediaMaxMb: number,
): number {
  return Math.floor(resolveMediaLimitBytes(kind, mediaMaxMb) * OUTBOUND_MEDIA_SAFETY_RATIO);
}

/** 人类可读的 MB 文案（日志用，保留一位小数） */
function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** base64 解码：非法字符不抛错（EVO 可能带 data: 前缀或空白），解不出来返回 undefined */
export function decodeMediaBase64(raw: string): Buffer | undefined {
  const withoutPrefix = raw.includes(",") ? (raw.split(",").pop() ?? "") : raw;
  const cleaned = withoutPrefix.replace(/\s+/g, "");
  if (cleaned === "") {
    return undefined;
  }
  const buffer = Buffer.from(cleaned, "base64");
  return buffer.length > 0 ? buffer : undefined;
}

/**
 * 取字节 + 闸门 + 落盘。
 *
 * 任何失败都**不抛异常**，而是返回 `{ ok:false }`，由调用方转成对客可解释的提示：
 * 媒体失败不该让整条消息变成 500（客户会以为机器人坏了）。
 */
export async function materializeInboundMedia(params: {
  message: EvoMediaMessage;
  /** 与出站共用同一份 EVO 配置 */
  account: { evoBaseUrl: string; evoApiKey: string; evoInstanceId?: string | undefined };
  /** controller 转发的 X-Evo-Instance 头（权威的 EVO 实例名） */
  instanceName: string;
  mediaMaxMb: number;
  logger: ChannelLogger;
  saveMedia: SaveMediaFn;
  fetchImpl?: typeof fetch;
}): Promise<MaterializeInboundMediaResult> {
  const { message, logger } = params;
  const limitBytes = resolveMediaLimitBytes(message.mediaKind, params.mediaMaxMb);
  const logPrefix = `[whatsapp-evo] media ${message.mediaKind} wamid=${message.wamid || "unknown"}`;

  // ① 先看 fileLength：不用下载就能挡掉大文件
  if (message.fileLengthBytes !== undefined && message.fileLengthBytes > limitBytes) {
    const detail = `fileLength ${formatMb(message.fileLengthBytes)} exceeds limit ${formatMb(limitBytes)}`;
    logger.warn?.(`${logPrefix}: ${detail}, not downloaded`);
    return { ok: false, reason: "too-large", detail };
  }

  // ② 取字节
  let base64: string | undefined;
  let source: "inline" | "evo" = "inline";
  let contentType = message.mimetype;

  if (message.inlineBase64 !== undefined) {
    base64 = message.inlineBase64;
  } else {
    source = "evo";
    const instanceName = resolveInstanceName({
      instanceNameFromHeader: params.instanceName,
      configInstanceName: params.account.evoInstanceId,
    });
    if (instanceName === undefined) {
      const detail = "EVO instance name unavailable (no X-Evo-Instance header, no evoInstanceId)";
      logger.error?.(`${logPrefix}: ${detail}`);
      return { ok: false, reason: "fetch-failed", detail };
    }
    const client = new EvoClient({
      baseUrl: params.account.evoBaseUrl,
      apiKey: params.account.evoApiKey,
      timeoutMs: EVO_MEDIA_REQUEST_TIMEOUT_MS,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    try {
      const fetched = await client.getMediaBase64({
        instanceName,
        wamid: message.wamid,
      });
      base64 = fetched.base64;
      contentType = fetched.mimetype ?? contentType;
    } catch (error) {
      const detail =
        error instanceof EvoClientError
          ? `http=${error.httpStatus}${error.timedOut ? " (timeout)" : ""}` +
            (error.responseExcerpt ? ` body=${error.responseExcerpt}` : "")
          : error instanceof Error
            ? error.message
            : String(error);
      logger.error?.(`${logPrefix}: fetch failed ${detail}`);
      return { ok: false, reason: "fetch-failed", detail };
    }
  }

  const buffer = base64 === undefined ? undefined : decodeMediaBase64(base64);
  if (buffer === undefined) {
    const detail = "media payload is empty or not valid base64";
    logger.error?.(`${logPrefix}: ${detail}`);
    return { ok: false, reason: "fetch-failed", detail };
  }

  // ③ 下载后再判一次：EVO 不给 fileLength 时这是唯一的闸门
  if (buffer.length > limitBytes) {
    const detail = `size ${formatMb(buffer.length)} exceeds limit ${formatMb(limitBytes)}`;
    logger.warn?.(`${logPrefix}: ${detail}, dropped`);
    return { ok: false, reason: "too-large", detail };
  }

  // ④ 字节签名校验：必须在上面的尺寸闸门之后、落盘之前
  const resolvedContentType =
    contentType !== undefined && contentType.trim() !== ""
      ? contentType.trim()
      : "application/octet-stream";
  const signature = detectMediaSignature(buffer, resolvedContentType);
  if (signature === false) {
    const detail = `bytes do not match declared type ${resolvedContentType} (${buffer.length} bytes)`;
    logger.warn?.(`${logPrefix}: ${detail}, dropped as corrupt`);
    return { ok: false, reason: "corrupt", detail };
  }

  try {
    const saved = await params.saveMedia({
      buffer,
      contentType: resolvedContentType,
      subdir: "inbound",
      maxBytes: limitBytes,
      ...(message.fileName === undefined ? {} : { originalFilename: message.fileName }),
    });
    logger.info?.(
      `${logPrefix}: saved via=${source} path=${saved.path} size=${saved.size} type=${resolvedContentType}`,
    );
    return {
      ok: true,
      path: saved.path,
      size: saved.size,
      contentType: saved.contentType ?? resolvedContentType,
      source,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error?.(`${logPrefix}: save failed ${detail}`);
    return { ok: false, reason: "fetch-failed", detail };
  }
}

/**
 * 与 outbound.ts 的 `resolveEvoInstanceName` 同义。
 *
 * 刻意不 import 那个函数：`outbound.ts` 引了 logger/evo-client，功能上没问题，
 * 但这里是"纯媒体逻辑"，保持依赖单向、便于单测。
 */
function resolveInstanceName(params: {
  instanceNameFromHeader: string;
  configInstanceName?: string | undefined;
}): string | undefined {
  const fromHeader = params.instanceNameFromHeader.trim();
  if (fromHeader !== "") {
    return fromHeader;
  }
  const fromConfig = params.configInstanceName?.trim() ?? "";
  return fromConfig === "" ? undefined : fromConfig;
}

/**
 * 组装喂给 agent 的正文。
 *
 * 规则（媒体方案 §3.4）：
 *   - 有 caption 用 caption（媒体只当附件，取不到时 AI 靠 caption 也能答）；
 *   - 没有 caption 用占位文案（**不给空 body**：部分模型会把空正文当成"本轮没内容"）；
 *   - 失败时追加一句说明，让 AI 据实回复，而不是假装看过。
 */
export function buildMediaBody(params: {
  message: EvoMediaMessage;
  failure?: MediaFailureReason;
}): string {
  const { message, failure } = params;
  const caption = message.caption.trim();
  const placeholder =
    message.mediaKind === "document"
      ? message.fileName === undefined
        ? MEDIA_PLACEHOLDER_DOCUMENT
        : `${MEDIA_PLACEHOLDER_DOCUMENT}：${message.fileName}`
      : MEDIA_PLACEHOLDER_IMAGE;
  const base = caption !== "" ? caption : placeholder;
  if (failure === undefined) {
    return base;
  }
  const notice =
    failure === "too-large"
      ? MEDIA_TOO_LARGE_NOTICE
      : failure === "corrupt"
        ? MEDIA_CORRUPT_NOTICE
        : MEDIA_FETCH_FAILED_NOTICE;
  return `${base}\n${notice}`;
}


/**
 * 按声明类型校验文件头。
 *
 * 返回 `true` = 通过，`false` = 明确不匹配，`undefined` = 无法判定（放行）。
 * 为什么用 `undefined` 兜底：文档类太多（docx/xlsx/zip/纯文本…），
 * 认不出就放行比误杀安全；真正会毒化会话的是图片被核心当图片喂给模型。
 */
export function detectMediaSignature(buffer: Buffer, contentType: string): boolean | undefined {
  const head = buffer.subarray(0, 12);
  const has = (bytes: number[], offset = 0): boolean =>
    head.length >= offset + bytes.length && bytes.every((b, i) => head[offset + i] === b);

  const jpeg = has([0xff, 0xd8, 0xff]);
  const png = has([0x89, 0x50, 0x4e, 0x47]);
  const gif = has([0x47, 0x49, 0x46]);
  const webp = has([0x52, 0x49, 0x46, 0x46]) && has([0x57, 0x45, 0x42, 0x50], 8);
  const pdf = has([0x25, 0x50, 0x44, 0x46]);
  const zip = has([0x50, 0x4b, 0x03, 0x04]);
  const ole = has([0xd0, 0xcf, 0x11, 0xe0]);

  const type = contentType.toLowerCase();
  if (type.startsWith("image/")) {
    if (type.includes("jpeg") || type.includes("jpg")) return jpeg;
    if (type.includes("png")) return png;
    if (type.includes("gif")) return gif;
    if (type.includes("webp")) return webp;
    // 其它 image/* 先看是不是任一已知图片头，认不出就放行
    return jpeg || png || gif || webp ? true : undefined;
  }
  if (type.includes("pdf")) return pdf;
  if (type.includes("wordprocessingml") || type.includes("spreadsheetml") || type.includes("zip")) return zip;
  if (type.includes("msword") || type.includes("ms-excel") || type.includes("powerpoint")) return ole;
  return undefined;
}
