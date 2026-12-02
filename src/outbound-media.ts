/**
 * 出站媒体的"加载 → 发送"适配层（**依赖 openclaw SDK**，所以独立成文件）。
 *
 * 两个调用方共享同一套规则：
 *   - `inbound.ts` 的 `delivery.deliver`（回复某条入站消息，能拿到 `X-Evo-Instance` 头）
 *   - `channel.ts` 的 `send.media`（agent 主动发送 / 定时任务，**没有**请求头，只能用配置里的实例名）
 *
 * 规则（媒体方案 §4）：
 *   1. 用核心的 `loadOutboundMediaFromUrl` 读字节 —— 它能处理 `media://`、本地路径与公网 URL，
 *      并且自带路径根校验（不要自己写 fs.readFile，会绕开核心的出站路径策略）；
 *   2. 按实际类别卡上限（图片 5MB、文档 mediaMaxMb），出站再乘 0.75 留 base64 膨胀余量；
 *   3. 视频/语音**不发**，记 WARN 返回 false，由调用方降级成文本；
 *   4. 失败返回 false 而不是抛错：调用方要用它决定"要不要补发文字"。
 */
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";

import type { ChannelLogger } from "./logger.js";
import { resolveOutboundMediaLimitBytes } from "./media.js";
import { resolveOutboundMediaType, sendEvoMedia } from "./outbound.js";

export type SendEvoMediaFromUrlParams = {
  /** 核心给的媒体地址（本地路径 / `media://` / http(s)） */
  mediaUrl: string;
  /** 同一条回复的文字，作为第一条媒体的 caption；没有就不传 */
  caption?: string | undefined;
  evoConfig: { evoBaseUrl: string; evoApiKey: string; evoInstanceId?: string | undefined };
  /** 入站回复路径用请求头；主动发送路径传空串（回落到 evoInstanceId） */
  instanceNameFromHeader: string;
  to: string;
  mediaMaxMb: number;
  logger: ChannelLogger;
  /** 主动发送时核心会下发允许读取的路径根，原样透传给 SDK */
  mediaLocalRoots?: readonly string[] | undefined;
  fetchImpl?: typeof fetch;
};

/**
 * 出站媒体的结果。
 *
 * ⚠️ 必须带上 `messageId`：2026-12-02 实测，核心拿到空 messageId 会判定
 * `adapter_returned_no_identity` 并把整条消息 **suppressed**（客户什么都收不到），
 * 报错却是"发送成功"。所以这里把 EVO 返回的真实 id 透传上去，
 * EVO 没给时由调用方生成合成 id（见 channel.ts）。
 */
export type SendEvoMediaFromUrlResult =
  | { ok: true; messageId: string; evoStatus: string }
  | { ok: false; reason: "unsupported" | "too-large" | "failed"; detail: string };

/** 发送一条出站媒体 */
export async function sendEvoMediaFromUrl(
  params: SendEvoMediaFromUrlParams,
): Promise<SendEvoMediaFromUrlResult> {
  const { logger } = params;
  try {
    // 先用"文档上限"装载（比图片宽松），装载后再按实际类别卡一次 ——
    // 反过来（先用图片上限装载）会让 6MB 的 PDF 在装载阶段就被拒，错误信息还不准。
    const loadLimit = Math.max(
      resolveOutboundMediaLimitBytes("image", params.mediaMaxMb),
      resolveOutboundMediaLimitBytes("document", params.mediaMaxMb),
    );
    const loaded = await loadOutboundMediaFromUrl(params.mediaUrl, {
      maxBytes: loadLimit,
      ...(params.mediaLocalRoots === undefined ? {} : { mediaLocalRoots: params.mediaLocalRoots }),
    });

    const mediaType = resolveOutboundMediaType({
      kind: loaded.kind,
      contentType: loaded.contentType,
    });
    if (mediaType === undefined) {
      logger.warn?.(
        `[whatsapp-evo] outbound media skipped: unsupported kind=${String(loaded.kind)} ` +
          `type=${loaded.contentType ?? "unknown"} (video/audio are out of scope)`,
      );
      return { ok: false, reason: "unsupported", detail: `kind=${String(loaded.kind)} type=${loaded.contentType ?? "unknown"}` };
    }

    const limit = resolveOutboundMediaLimitBytes(mediaType, params.mediaMaxMb);
    if (loaded.buffer.length > limit) {
      logger.warn?.(
        `[whatsapp-evo] outbound media skipped: size ${loaded.buffer.length} exceeds limit ${limit}`,
      );
      return { ok: false, reason: "too-large", detail: `size ${loaded.buffer.length} > limit ${limit}` };
    }

    const sent = await sendEvoMedia({
      config: params.evoConfig,
      instanceNameFromHeader: params.instanceNameFromHeader,
      to: params.to,
      base64: loaded.buffer.toString("base64"),
      mimetype:
        loaded.contentType ?? (mediaType === "image" ? "image/jpeg" : "application/octet-stream"),
      mediaType,
      ...(params.caption === undefined ? {} : { caption: params.caption }),
      ...(loaded.fileName === undefined ? {} : { fileName: loaded.fileName }),
      logger,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    return { ok: true, messageId: sent.messageId ?? "", evoStatus: sent.evoStatus ?? "" };
  } catch (error) {
    logger.error?.(
      `[whatsapp-evo] outbound media failed (${params.mediaUrl}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}
