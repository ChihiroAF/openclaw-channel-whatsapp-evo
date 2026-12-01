import { maskRecipient } from "./logger.js";
import { EvoClient, EvoClientError, toEvoNumber } from "./evo-client.js";
/**
 * 决定出站用哪个 EVO 实例名。
 *
 * 顺序：请求头（controller 转发时下发，权威）→ 配置 `evoInstanceId`（兜底）。
 * 两者都没有时**明确抛错**：静默用错实例的后果是"把消息发到别人的号码上"，比失败严重得多。
 */
export function resolveEvoInstanceName(params) {
    const fromHeader = params.instanceNameFromHeader.trim();
    if (fromHeader !== "") {
        return fromHeader;
    }
    const fromConfig = params.configInstanceName?.trim() ?? "";
    if (fromConfig !== "") {
        return fromConfig;
    }
    throw new Error("EVO instance name is unavailable: no X-Evo-Instance header on the inbound request and no evoInstanceId in channels.whatsapp-evo config");
}
/**
 * 发送一条文本回复。
 *
 * 出错时把 EVO 的原始状态码与响应摘要**原样抛出**（见 `EvoClientError`）：
 * 上层会把它作为 delivery.onError 记录下来，联调时能一眼分辨是插件、EVO 还是 WhatsApp 侧的问题。
 */
export async function sendEvoText(params) {
    const { config, to, text, logger } = params;
    const number = toEvoNumber(to);
    if (number === undefined) {
        throw new Error(`cannot resolve a valid EVO recipient number from: ${maskRecipient(to)}`);
    }
    const trimmedText = text.trim();
    if (trimmedText === "") {
        // 空回复不发送：调用 EVO 只会浪费一次请求，且可能触发平台侧校验错误
        throw new Error("refusing to send an empty text reply");
    }
    const instanceName = resolveEvoInstanceName({
        instanceNameFromHeader: params.instanceNameFromHeader,
        configInstanceName: config.evoInstanceId,
    });
    const client = new EvoClient({
        baseUrl: config.evoBaseUrl,
        apiKey: config.evoApiKey,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    let result;
    try {
        result = await client.sendText({ instanceName, number, text: trimmedText });
    }
    catch (error) {
        // 失败也要留下痕迹。特别是**主动发送**（message 工具 / 定时任务）那条路径：
        // 它没有 `delivery.onError` 兜底，不在这里记就等于静默失败。
        // 带上脱敏号码 + 实例名 + EVO 状态码/响应摘要，联调时能一眼分辨是插件、EVO 还是 WhatsApp 侧的问题。
        const detail = error instanceof EvoClientError
            ? `http=${error.httpStatus}${error.timedOut ? " (timeout)" : ""}` +
                (error.responseExcerpt ? ` body=${error.responseExcerpt}` : "")
            : error instanceof Error
                ? error.message
                : String(error);
        logger.error?.(`[whatsapp-evo] send failed to ${maskRecipient(number)} via instance ${instanceName}: ${detail}`);
        throw error;
    }
    // ⚠️ NFR-3：日志里不出现完整号码，只留后四位
    logger.debug?.(`[whatsapp-evo] text sent to ${maskRecipient(number)} via instance ${instanceName} ` +
        `(http=${result.httpStatus}, status=${result.status || "unknown"}, wamid=${result.messageId || "unknown"})`);
    return { messageId: result.messageId, to: number, evoStatus: result.status };
}
/**
 * 发送一条媒体回复。
 *
 * 与 `sendEvoText` 的三点差异：
 *  1. 走 `/message/sendMedia`，`media` 传 **base64**（实例没有公网地址，EVO 拉不到我们的文件）；
 *  2. 文档必须带 `fileName`，否则客户端展示异常（`buildSendMediaBody` 里已做空值剔除）；
 *  3. 失败同样**原样抛出**，由调用方决定是否降级成文本。
 */
export async function sendEvoMedia(params) {
    const { config, to, logger, base64, mimetype, mediaType } = params;
    const number = toEvoNumber(to);
    if (number === undefined) {
        throw new Error(`cannot resolve a valid EVO recipient number from: ${maskRecipient(to)}`);
    }
    if (base64.trim() === "") {
        throw new Error("refusing to send an empty media payload");
    }
    const instanceName = resolveEvoInstanceName({
        instanceNameFromHeader: params.instanceNameFromHeader,
        configInstanceName: config.evoInstanceId,
    });
    const client = new EvoClient({
        baseUrl: config.evoBaseUrl,
        apiKey: config.evoApiKey,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    let result;
    try {
        result = await client.sendMedia({
            instanceName,
            number,
            mediaType,
            mimetype,
            base64,
            ...(params.caption === undefined ? {} : { caption: params.caption }),
            ...(params.fileName === undefined ? {} : { fileName: params.fileName }),
        });
    }
    catch (error) {
        const detail = error instanceof EvoClientError
            ? `http=${error.httpStatus}${error.timedOut ? " (timeout)" : ""}` +
                (error.responseExcerpt ? ` body=${error.responseExcerpt}` : "")
            : error instanceof Error
                ? error.message
                : String(error);
        logger.error?.(`[whatsapp-evo] send media (${mediaType}) failed to ${maskRecipient(number)} via instance ${instanceName}: ${detail}`);
        throw error;
    }
    logger.debug?.(`[whatsapp-evo] media (${mediaType}, ${mimetype}) sent to ${maskRecipient(number)} via instance ${instanceName} ` +
        `(http=${result.httpStatus}, status=${result.status || "unknown"}, wamid=${result.messageId || "unknown"})`);
    return { messageId: result.messageId, to: number, evoStatus: result.status };
}
/** 可发送的媒体类型（视频/语音本次不支持 → undefined，由调用方降级成文本提示） */
export function resolveOutboundMediaType(params) {
    const kind = params.kind?.trim().toLowerCase() ?? "";
    if (kind === "image" || kind === "document") {
        return kind;
    }
    if (kind !== "") {
        // video / audio / unknown 明确不支持
        return undefined;
    }
    const contentType = params.contentType?.trim().toLowerCase() ?? "";
    if (contentType.startsWith("image/")) {
        return "image";
    }
    if (contentType !== "" && !contentType.startsWith("video/") && !contentType.startsWith("audio/")) {
        return "document";
    }
    return undefined;
}
