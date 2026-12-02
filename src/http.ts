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

    // 🔴 **必须在 handler 内 await dispatch，不能先回 200 再异步跑。**
    //
    // 2026-12-02 实测（prod 实例 xiao-1bfb96c4）：改成"先回 200 + void dispatch()"之后，
    // **每一条入站**都被核心拒绝：
    //   GatewayDrainingError: Gateway is draining; new tasks are not accepted
    // 原因：HTTP handler 是被核心包在 `runWithGatewayWorkAdmission` 作用域里执行的，
    // handler 一返回，该作用域即关闭；detached 的 promise 再跑就算"作用域外的工作"，一律拒。
    // 而 SDK **没有**把 `runWithGatewayIndependentRootWorkAdmission` /
    // `runWithGatewayDetachedWorkAdmission` 暴露给插件（只在内部 delivery-queue 里用），
    // 插件侧拿不到"脱离请求但合法"的入口 ⇒ 只能回到 await。
    //
    // 代价：一轮 agent turn 通常超过 controller 的 10s 转发超时（`WhatsApp.ForwardTimeoutSeconds`），
    // controller 会记一条 `ALERT forward failed ... timeout`。已核实 controller **不重试**
    // （`wabawebhooklogic.go` 注释："任何失败只记日志、不向上抛，避免上游重试风暴"），
    // 所以这条日志只是噪声，不会造成重复回复。
    // 状态码仍然**恒为 200**：插件侧失败不该让 controller 记成"被插件拒绝"。
    try {
      await params.dispatch(parsed, instanceName);
    } catch (error) {
      params.logger.error?.(
        `[whatsapp-evo] inbound dispatch failed (wamid=${
          parsed.message.wamid || "unknown"
        }, kind=${parsed.kind}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sendText(res, 200, parsed.kind === "media" ? "media-accepted" : "accepted");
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
