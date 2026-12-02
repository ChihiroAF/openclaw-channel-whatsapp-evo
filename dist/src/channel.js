/**
 * 渠道插件装配：出站目标解析、消息适配器、会话路由。
 */
import { buildChannelOutboundSessionRoute, createChatChannelPlugin, } from "openclaw/plugin-sdk/channel-core";
import { createMessageReceiptFromOutboundResults, defineChannelMessageAdapter, } from "openclaw/plugin-sdk/channel-outbound";
import { DEFAULT_ACCOUNT_ID, resolveEvoAccount } from "./accounts.js";
import { createWabaEvoChannelPluginBase, WABA_EVO_CHANNEL_ID } from "./channel-base.js";
import { WHATSAPP_NUMBER_MAX_DIGITS, WHATSAPP_NUMBER_MIN_DIGITS, } from "./constants.js";
import { startWabaEvoGatewayAccount } from "./gateway.js";
import { getChannelLogger } from "./logger.js";
import { resolveMediaMessageId } from "./message-id.js";
import { sendEvoMediaFromUrl } from "./outbound-media.js";
import { sendEvoText } from "./outbound.js";
import { wabaEvoChannelStatus } from "./status.js";
/**
 * 目标串里的号码形状：E.164 纯数字。
 * 位数区间定义在 `constants.ts`（单一定义，那里写明了作用域与"为什么 toEvoNumber 不用它"）。
 */
const WABA_EVO_TARGET_DIGITS_PATTERN = new RegExp(`^[0-9]{${WHATSAPP_NUMBER_MIN_DIGITS},${WHATSAPP_NUMBER_MAX_DIGITS}}$`);
/**
 * 出站目标规范化：把 agent / 用户写的目标转成纯数字的国际号码。
 *
 * 接受 `whatsapp-evo:8613800138000`、`whatsapp:8613800138000`、`+8613800138000`、
 * `8613800138000@s.whatsapp.net` 等写法，一律归一为纯数字（EVO 的 `number` 字段要求）。
 */
export function normalizeWabaEvoTarget(raw) {
    const trimmed = raw.trim();
    if (!trimmed) {
        return undefined;
    }
    const withoutChannel = trimmed
        .replace(/^whatsapp-evo:/i, "")
        .replace(/^whatsapp:/i, "")
        .replace(/^\+/, "");
    const digits = withoutChannel.split("@")[0]?.split(":")[0]?.replace(/[^\d]/g, "") ?? "";
    return WABA_EVO_TARGET_DIGITS_PATTERN.test(digits) ? digits : undefined;
}
/**
 * 取本次发送用的账户。
 *
 * ⚠️ **不能直接用 `ctx.account`**：2026-12-02 实测，AI 通过 **message 工具**发媒体时，
 * 核心传下来的 ctx 里 `account` 是 `undefined`，适配器读 `account.evoBaseUrl` 会抛
 * `Cannot read properties of undefined (reading 'evoBaseUrl')`，随后 delivery-recovery
 * 进入 `send_attempt_started` 盲重试死循环 —— 现象就是"AI 卡住不回"。
 * 所以：优先用 ctx.account，缺失时按 accountId 从 cfg 重新解析。
 */
function resolveSendAccount(ctx) {
    const fromCtx = ctx.account;
    if (fromCtx !== undefined && typeof fromCtx.evoBaseUrl === "string") {
        return fromCtx;
    }
    const accountId = typeof ctx.accountId === "string" ? ctx.accountId : undefined;
    return resolveEvoAccount({
        cfg: ctx.cfg,
        ...(accountId === undefined ? {} : { accountId }),
    });
}
const wabaEvoMessageAdapter = defineChannelMessageAdapter({
    id: WABA_EVO_CHANNEL_ID,
    // ⚠️ 这里的 `media: true` 决定核心**愿不愿意**把媒体交给本渠道。
    // 只实现下面的 `send.media` 而漏掉这一句，现象是"AI 明明产出了图片，客户端啥也没收到"且不报错
    // （与当年漏写 plugins.entries.<id>.enabled 同类）。
    durableFinal: { capabilities: { text: true, media: true } },
    send: {
        text: async (ctx) => {
            const account = resolveSendAccount(ctx);
            const result = await sendEvoText({
                config: {
                    evoBaseUrl: account.evoBaseUrl,
                    evoApiKey: account.evoApiKey,
                    ...(account.evoInstanceId === undefined ? {} : { evoInstanceId: account.evoInstanceId }),
                },
                // ⚠️ 这条路径是 **agent 主动发送**（message 工具 / 定时任务），不是"回复某条入站消息"，
                // 所以**没有** `X-Evo-Instance` 头可依赖 ⇒ 只能落回配置里的 evoInstanceId。
                // 这也是 bind 时**必须**把 evoInstanceId 一起写进 channels.whatsapp-evo 的原因。
                instanceNameFromHeader: "",
                to: ctx.to,
                text: ctx.text,
                // 主动发送的 ctx 上没有 logger（ChannelMessageSendTextContext 只有 cfg/to/text/accountId），
                // 所以从模块级取（gateway 启动时注入的宿主日志器）。
                // ⚠️ 别退回 noopLogger：那会让主动发送失败时**一条日志都不留**。
                logger: getChannelLogger(),
            });
            return {
                messageId: result.messageId,
                receipt: createMessageReceiptFromOutboundResults({
                    results: [{ channel: WABA_EVO_CHANNEL_ID, messageId: result.messageId }],
                    kind: "text",
                }),
            };
        },
        /**
         * 主动发送媒体（message 工具 / 定时任务）。
         *
         * ⚠️ 与 `text` 一样：这条路径**没有** `X-Evo-Instance` 头，只能靠配置里的 `evoInstanceId`。
         * ⚠️ 失败要抛错而不是静默返回：核心会把错误回报给发起发送的一方。
         */
        media: async (ctx) => {
            const account = resolveSendAccount(ctx);
            const logger = getChannelLogger();
            // 核心按单条媒体调用本适配器，正常给的是 `mediaUrl`；个别版本/路径可能只给 `mediaUrls`
            const mediaUrl = typeof ctx.mediaUrl === "string" && ctx.mediaUrl.trim() !== ""
                ? ctx.mediaUrl
                : Array.isArray(ctx.mediaUrls) && typeof ctx.mediaUrls[0] === "string"
                    ? ctx.mediaUrls[0]
                    : undefined;
            if (mediaUrl === undefined) {
                throw new Error("whatsapp-evo: send.media called without a mediaUrl");
            }
            // `ctx.mediaUrl` 由核心按 `loadOutboundMediaFromUrl` 的契约给出（本地路径 / media:// / http(s)）
            const result = await sendEvoMediaFromUrl({
                mediaUrl,
                ...(typeof ctx.text === "string" && ctx.text.trim() !== "" ? { caption: ctx.text } : {}),
                evoConfig: {
                    evoBaseUrl: account.evoBaseUrl,
                    evoApiKey: account.evoApiKey,
                    ...(account.evoInstanceId === undefined ? {} : { evoInstanceId: account.evoInstanceId }),
                },
                instanceNameFromHeader: "",
                to: ctx.to,
                mediaMaxMb: account.mediaMaxMb,
                logger,
                ...(Array.isArray(ctx.mediaLocalRoots) ? { mediaLocalRoots: ctx.mediaLocalRoots } : {}),
            });
            if (!result.ok) {
                throw new Error(`whatsapp-evo: media was not sent (${result.reason}: ${result.detail}); ` +
                    "check the instance log for the [whatsapp-evo] outbound media lines");
            }
            // ⚠️ **不能返回空 messageId**：核心会判 `adapter_returned_no_identity` 并把这轮
            // 回复整条 suppressed（客户收不到、日志还写着成功）。EVO 正常会给真实 id；
            // 万一没给，塞一个合成 id（语义上"这条消息已交付给 EVO"）。
            const mediaMessageId = resolveMediaMessageId(result.messageId);
            return {
                messageId: mediaMessageId,
                receipt: createMessageReceiptFromOutboundResults({
                    results: [{ channel: WABA_EVO_CHANNEL_ID, messageId: mediaMessageId }],
                    kind: "media",
                }),
            };
        },
    },
});
export const wabaEvoChannelPlugin = createChatChannelPlugin({
    base: {
        ...createWabaEvoChannelPluginBase(),
        messaging: {
            normalizeTarget: normalizeWabaEvoTarget,
            // 只有单聊：群消息在 payload 解析阶段就被丢掉，这里不该声明 group
            inferTargetChatType: () => "direct",
            targetResolver: {
                looksLikeId: (raw) => normalizeWabaEvoTarget(raw) !== undefined,
                hint: "<digits-e164-without-plus>",
            },
            resolveOutboundSessionRoute: ({ cfg, agentId, accountId, target }) => {
                const peerId = normalizeWabaEvoTarget(target);
                if (!peerId) {
                    return null;
                }
                // recipientSessionExact: 收件人就是会话本身（没有 thread / 群的概念），
                // 否则同一个客户会因为"每次目标写法不同"而落到不同会话。
                return buildChannelOutboundSessionRoute({
                    cfg,
                    agentId,
                    channel: WABA_EVO_CHANNEL_ID,
                    accountId,
                    recipientSessionExact: true,
                    peer: { kind: "direct", id: peerId },
                    chatType: "direct",
                    from: `${WABA_EVO_CHANNEL_ID}:${accountId ?? DEFAULT_ACCOUNT_ID}`,
                    to: peerId,
                });
            },
        },
        status: wabaEvoChannelStatus,
        gateway: {
            startAccount: async (ctx) => await startWabaEvoGatewayAccount(ctx),
        },
        message: wabaEvoMessageAdapter,
    },
    outbound: {
        base: { deliveryMode: "direct" },
        attachedResults: {
            channel: WABA_EVO_CHANNEL_ID,
            sendText: async ({ account, to, text }) => await sendEvoText({
                config: {
                    evoBaseUrl: account.evoBaseUrl,
                    evoApiKey: account.evoApiKey,
                    ...(account.evoInstanceId === undefined
                        ? {}
                        : { evoInstanceId: account.evoInstanceId }),
                },
                instanceNameFromHeader: "",
                to,
                text,
                // 同 message 适配器：主动发送没有 logger 可注入，从模块级取（见 logger.ts）
                logger: getChannelLogger(),
            }),
        },
    },
});
