/**
 * 入站 HTTP handler：接收 controller 转发过来的 EVO 事件。
 *
 * 契约（与 controller 的 `wabawebhooklogic.go` 对应）：
 *   POST /whatsapp-evo/webhook
 *   X-Evo-Instance: <EVO 实例名>      ← 出站回复时要用它
 *   Body: EVO 原始 payload（**原始字节**，controller 未做任何改写）
 *
 * ⚠️ 与 Meta 时代的一个关键差异：**调用方是 controller，不是 Meta**。
 * 所以这里不需要"永远回 200 以免上游重试 7 天"——controller 已经把 200 回给 EVO 了。
 * 反而应该**如实回非 2xx**：controller 会把转发结果写进日志，那是我们唯一能看见插件侧失败的入口。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ChannelLogger } from "./logger.js";
import { EVO_INSTANCE_HEADER, MAX_WEBHOOK_BODY_BYTES } from "./constants.js";
import { parseEvoWebhook, type EvoIncomingMessage } from "./payload.js";

export type WabaEvoHttpHandlerParams = {
  logger: ChannelLogger;
  /** 把一条已解析的入站消息（文本/媒体/暂不支持的媒体）交给 agent；`instanceName` 来自请求头 */
  dispatch: (inbound: EvoIncomingMessage, instanceName: string) => Promise<void>;
  /** 便于测试注入 */
  bodyLimitBytes?: number;
};

/** 读取原始 body（超限即中断），返回值区分"超限"与"读失败" */
function readRawBody(
  req: IncomingMessage,
  limitBytes: number,
): Promise<
  { ok: true; body: Buffer } | { ok: false; reason: "too-large" | "read-error" }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result: { ok: true; body: Buffer } | { ok: false; reason: "too-large" | "read-error" },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes) {
        // 与 controller 侧的 MaxWebhookBodyBytes 对齐（1MB）
        finish({ ok: false, reason: "too-large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, body: Buffer.concat(chunks) }));
    req.on("error", () => finish({ ok: false, reason: "read-error" }));
  });
}

/** 取请求头里的单个值（同名多头时取第一个） */
function readHeader(req: IncomingMessage, name: string): string {
  const raw = req.headers[name];
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return (raw[0] ?? "").trim();
  }
  return "";
}

/** 组装 webhook 的 HTTP handler（由 gateway 注册到插件路由表） */
export function createWabaEvoHttpHandler(params: WabaEvoHttpHandlerParams) {
  const limitBytes = params.bodyLimitBytes ?? MAX_WEBHOOK_BODY_BYTES;

  return async function handleWabaEvoHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      sendText(res, 405, "method not allowed");
      return;
    }

    const raw = await readRawBody(req, limitBytes);
    if (!raw.ok) {
      if (raw.reason === "too-large") {
        params.logger.warn?.(
          `[whatsapp-evo] inbound webhook exceeds ${limitBytes} bytes, rejected with 413`,
        );
        sendText(res, 413, "payload too large");
        return;
      }
      params.logger.error?.("[whatsapp-evo] failed to read inbound webhook body");
      sendText(res, 400, "cannot read request body");
      return;
    }

    // 出站实例名必须来自请求头（payload 里的 instance 字段 v1/v2 形态不一致，不可依赖）
    const instanceName = readHeader(req, EVO_INSTANCE_HEADER);

    const parsed = parseEvoWebhook(raw.body);

    if (parsed.kind === "skip") {
      // **正常路径**：回执、连接状态、自己发的消息、群消息、贴纸等走这里。
      // 记 INFO 即可，便于联调时判断"是没收到事件"还是"收到了但被判定为不可投递"。
      params.logger.info?.(
        `[whatsapp-evo] inbound skipped (reason=${parsed.reason}` +
          `${parsed.wamid ? `, wamid=${parsed.wamid}` : ""}` +
          `${instanceName ? `, instance=${instanceName}` : ", instance=<missing header>"})`,
      );
      sendText(res, 200, "skipped");
      return;
    }

    // ⚠️ **先回 200，再异步处理**（不要 await dispatch）。
    //
    // 原因：一轮处理要等整个 agent turn，媒体消息还要多一次"回查 EVO 取字节"；
    // 而 controller 的转发超时是 10s（`WhatsApp.ForwardTimeoutSeconds`）⇒ 同步 await
    // 会让 controller 每次都记 `ALERT forward failed ... timeout`（消息其实没丢，纯噪声），
    // 加了媒体之后只会更频繁。
    //
    // 代价必须交代清楚：**插件侧失败不再体现为 HTTP 状态码**，controller 日志里看不出插件报错。
    // 所以失败一律在本函数里记 ERROR（带 wamid），排查时看实例 Pod 日志。
    sendText(res, 200, parsed.kind === "media" ? "media-accepted" : "accepted");

    void params.dispatch(parsed, instanceName).catch((error) => {
      params.logger.error?.(
        `[whatsapp-evo] inbound dispatch failed (200 already returned, wamid=${
          parsed.message.wamid || "unknown"
        }, kind=${parsed.kind}): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };
}

function sendText(res: ServerResponse, status: number, body: string): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(body);
}
