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

    // 🔴 dispatch 必须在 handler 内的 admission 作用域里跑（detached 会被判 GatewayDrainingError），
    // 但又不能让 controller 等整个回合（它 10s 就断，断了核心会取消这一轮）。
    // 解法：**先把 200 发出去，handler 不返回，继续 await**。
    //   - controller 毫秒级拿到 200 ⇒ 不触发 10s 超时，也不会断开连接去取消工作
    //   - handler 尚未返回 ⇒ 仍处于 admission 作用域内 ⇒ 不会被判 draining
    // 2026-12-02 在 prod 实例 xiao-1bfb96c4 上实测验证过（v0.3.2 起）。
    // ⚠️ 这不等于"持久化队列"：进程重启会丢掉进行中的回合。真正的异步（长任务/高并发）
    // 需要内核的 durable ingress queue，但 SDK 目前没把它暴露给插件（`channel.inbound.run`
    // 内部也是同步 await），所以要等平台开放入口再升级。
    sendText(res, 200, parsed.kind === "media" ? "media-accepted" : "accepted");

    try {
      await params.dispatch(parsed, instanceName);
    } catch (error) {
      params.logger.error?.(
        `[whatsapp-evo] inbound dispatch failed (wamid=${
          parsed.message.wamid || "unknown"
        }, kind=${parsed.kind}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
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
