import { EVO_INSTANCE_HEADER, MAX_WEBHOOK_BODY_BYTES } from "./constants.js";
import { parseEvoWebhook } from "./payload.js";
/** 读取原始 body（超限即中断），返回值区分"超限"与"读失败" */
function readRawBody(req, limitBytes) {
    return new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const finish = (result) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(result);
        };
        req.on("data", (chunk) => {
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
function readHeader(req, name) {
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
export function createWabaEvoHttpHandler(params) {
    const limitBytes = params.bodyLimitBytes ?? MAX_WEBHOOK_BODY_BYTES;
    return async function handleWabaEvoHttpRequest(req, res) {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "POST") {
            sendText(res, 405, "method not allowed");
            return;
        }
        const raw = await readRawBody(req, limitBytes);
        if (!raw.ok) {
            if (raw.reason === "too-large") {
                params.logger.warn?.(`[whatsapp-evo] inbound webhook exceeds ${limitBytes} bytes, rejected with 413`);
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
            params.logger.info?.(`[whatsapp-evo] inbound skipped (reason=${parsed.reason}` +
                `${parsed.wamid ? `, wamid=${parsed.wamid}` : ""}` +
                `${instanceName ? `, instance=${instanceName}` : ", instance=<missing header>"})`);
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
            params.logger.error?.(`[whatsapp-evo] inbound dispatch failed (200 already returned, wamid=${parsed.message.wamid || "unknown"}, kind=${parsed.kind}): ${error instanceof Error ? error.message : String(error)}`);
        });
    };
}
function sendText(res, status, body) {
    if (res.writableEnded || res.destroyed) {
        return;
    }
    res.statusCode = status;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(body);
}
