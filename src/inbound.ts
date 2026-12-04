/**
 * 入站派发：把规范化后的消息交给 openclaw agent，并把 agent 的回复发回客户（经 EVO）。
 *
 * 机制（三步链路，与核心 `dispatchInboundDirectDm` 同构）：
 *   1. `resolveChannelInboundRouteEnvelope` —— 决定这条消息落在哪个 agent / session；
 *   2. `resolveStableChannelMessageIngress` —— **准入判定**（dmPolicy / allowFrom 在这里生效）；
 *   3. `channelRuntime.inbound.dispatch(...)` —— 真正把 turn 交给 agent；
 *   4. `delivery.deliver(payload, {kind:"final"})` —— 拿最终回复 → 通过 EVO 发回客户。
 *
 * ★ 两个刻意为之的决定：
 *  ① **不传 `dmScope`**：由核心自己从配置的 `session.dmScope` 读取（核心的
 *     `dispatchInboundDirectDm` 也只传 `{cfg, channel, accountId, peer}`）。
 *     骨架里曾硬编码 `per-account-channel-peer`，那会让插件侧的假设与实例配置脱节——
 *     而实例配置里我们写的是 `per-channel-peer`。
 *  ② **插件不再自建一层白名单**：准入完全交给核心。两边各写一套的结果是
 *     "配置说 open、插件却按自己的规则拒绝"，而且现象是静默不回复。
 *
 * ★ 媒体（v0.3.0 起）：
 *  - 入站：图片/文档 → `materializeInboundMedia` 取字节落盘 → 把**本地路径**放进 `media[]`；
 *    视频/语音 → 带一句"暂不支持"的正文派发（**不再静默丢弃**）；
 *  - 出站：`payload.mediaUrls` → `loadOutboundMediaFromUrl` 读字节 → base64 → sendMedia，
 *    文本作为第一条媒体的 caption；媒体全军覆没时降级为纯文本（不能"图没发成、话也没说"）。
 */
import {
  buildChannelInboundEventContext,
  resolveChannelInboundRouteEnvelope,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveStableChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";

import type { ResolvedEvoAccount } from "./accounts.js";
import {
  MEDIA_PLACEHOLDER_AUDIO,
  MEDIA_PLACEHOLDER_VIDEO,
  USER_FACING_TURN_ERROR_NOTICE,
  WABA_EVO_CHANNEL_ID,
} from "./constants.js";
import type { ChannelLogger } from "./logger.js";
import { maskRecipient } from "./logger.js";
import { buildMediaBody, materializeInboundMedia, type SaveMediaFn } from "./media.js";
import { sendEvoMediaFromUrl } from "./outbound-media.js";
import { sendEvoText } from "./outbound.js";
import type { EvoIncomingMessage } from "./payload.js";

export type DispatchWabaEvoInboundParams = {
  account: ResolvedEvoAccount;
  cfg: unknown;
  channelRuntime: PluginRuntime["channel"];
  logger: ChannelLogger;
  /** 已解析的入站消息（text / media / unsupported_media，skip 不会走到这里） */
  inbound: EvoIncomingMessage;
  /**
   * controller 转发的 `X-Evo-Instance` 头原值。
   * 它必须**随请求透传到这里**（而不是从 payload 里解析）：v1 payload 的 `instance` 是对象、
   * v2 是字符串，形态不稳定；头是 controller 按映射表下发的，权威且稳定。
   */
  instanceNameFromHeader: string;
  fetchImpl?: typeof fetch;
};

/**
 * SDK `saveMediaBuffer` 的适配层。
 *
 * 放在这里（而不是 media.ts）是为了让 media.ts 保持"零 SDK 依赖"，能被 `tsconfig.pure` 离线单测。
 */
const saveMediaViaSdk: SaveMediaFn = async (params) => {
  const saved = await saveMediaBuffer(
    params.buffer,
    params.contentType,
    params.subdir,
    params.maxBytes,
    params.originalFilename,
  );
  return {
    path: saved.path,
    size: saved.size,
    ...(saved.contentType === undefined ? {} : { contentType: saved.contentType }),
  };
};

/** 出站媒体来源：`mediaUrls`（复数）优先，退回 `mediaUrl`（单数） */
function collectReplyMediaUrls(payload: { mediaUrls?: unknown; mediaUrl?: unknown }): string[] {
  const urls: string[] = [];
  if (Array.isArray(payload.mediaUrls)) {
    for (const item of payload.mediaUrls) {
      if (typeof item === "string" && item.trim() !== "") {
        urls.push(item.trim());
      }
    }
  }
  if (urls.length === 0 && typeof payload.mediaUrl === "string" && payload.mediaUrl.trim() !== "") {
    urls.push(payload.mediaUrl.trim());
  }
  return urls;
}

/** 把一条入站消息派发给 agent。异常由上层（http handler）捕获并记录。 */
export async function dispatchWabaEvoInbound(params: DispatchWabaEvoInboundParams): Promise<void> {
  const { account, cfg, channelRuntime, logger, inbound } = params;

  const peerId = inbound.message.senderNumber;
  if (!peerId) {
    logger.warn?.("[whatsapp-evo] inbound message without sender, dropped");
    return;
  }

  // 排查用：明确记录发送方标识来源（phone / bsuid），否则"没回复"很难看出是哪一类
  logger.info?.(
    `[whatsapp-evo] inbound ${inbound.kind} from ${maskRecipient(peerId)} senderKind=${
      "senderKind" in inbound.message ? inbound.message.senderKind : "unknown"
    }`,
  );

  const senderName = inbound.message.senderName;
  const timestamp =
    inbound.kind === "unsupported_media" ? undefined : inbound.message.timestampSeconds;

  // 0. 先把"这一轮交给 agent 的正文 + 附件"算出来（失败也要有正文，见媒体方案 §3.4）
  const { body: agentText, mediaFacts } = await resolveInboundContent({
    inbound,
    account,
    logger,
    instanceNameFromHeader: params.instanceNameFromHeader,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });

  const evoConfig = {
    evoBaseUrl: account.evoBaseUrl,
    evoApiKey: account.evoApiKey,
    ...(account.evoInstanceId === undefined ? {} : { evoInstanceId: account.evoInstanceId }),
  };

  // 1. 路由：决定 agentId / sessionKey（dmScope 由核心按配置判定，见文件头注释 ①）
  const { route, buildEnvelope } = resolveChannelInboundRouteEnvelope({
    cfg,
    channel: WABA_EVO_CHANNEL_ID,
    accountId: account.accountId,
    peer: { kind: "direct", id: peerId },
  });

  // 2. 准入判定：dmPolicy / allowFrom 在这里生效
  const ingress = await resolveStableChannelMessageIngress({
    channelId: WABA_EVO_CHANNEL_ID,
    accountId: account.accountId,
    cfg,
    identity: { key: "sender", entryIdPrefix: "whatsapp-evo-entry" },
    subject: { stableId: peerId },
    conversation: { kind: "direct", id: peerId },
    contextBinding: {
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      messageId: inbound.message.wamid,
      inboundEventKind: "user_request",
    },
    // 这两个值来自实例 openclaw.json 的 channels.whatsapp-evo，由 controller 在 bind 时写入。
    // ⚠️ dmPolicy 必须是 "open" 且 allowFrom 含 "*"，否则核心会**静默丢弃**客户消息（见 §2.4.1）。
    dmPolicy: account.dmPolicy as "open" | "allowlist" | "pairing",
    allowFrom: account.allowFrom,
  });

  if (ingress.ingress.admission !== "dispatch") {
    // 预期行为（例如 dmPolicy=allowlist 且号码不在名单里）：只记日志，不报错
    logger.info?.(
      `[whatsapp-evo] inbound blocked by channel ingress policy (admission=${ingress.ingress.admission}, ` +
        `dmPolicy=${account.dmPolicy}, sender=${maskRecipient(peerId)})`,
    );
    return;
  }

  // 3. 组装上下文
  const target = `${WABA_EVO_CHANNEL_ID}:${peerId}`;
  const body = buildEnvelope({
    channel: "WhatsApp",
    from: senderName || peerId,
    ...(timestamp === undefined ? {} : { timestamp }),
    body: agentText,
  });

  const ctxPayload = buildChannelInboundEventContext({
    channel: WABA_EVO_CHANNEL_ID,
    accountId: route.accountId ?? account.accountId,
    messageId: inbound.message.wamid,
    messageIdFull: inbound.message.wamid,
    ...(timestamp === undefined ? {} : { timestamp }),
    from: target,
    sender: {
      id: peerId,
      ...(senderName ? { name: senderName } : {}),
    },
    conversation: { kind: "direct", id: peerId, label: senderName || peerId },
    route: {
      agentId: route.agentId,
      dmScope: route.dmScope,
      accountId: route.accountId,
      routeSessionKey: route.sessionKey,
      dispatchSessionKey: route.sessionKey,
    },
    reply: { to: target, originatingTo: target },
    message: {
      body,
      bodyForAgent: agentText,
      rawBody: agentText,
      commandBody: agentText,
    },
    // 核心据此把附件路径喂给模型（`MediaPaths` 由核心组装）
    ...(mediaFacts.length === 0 ? {} : { media: mediaFacts }),
    channelIngress: ingress,
  });

  // 4. 派发，并把最终回复发回客户
  //
  // 失败兜底（2026-12-02 实测补）：模型 400 时客户那边**一片安静**，
  // 客户会以为没发出去而反复重发。这里记录"是否真的发出过东西"和"是否出错"，
  // 一轮结束后若"什么都没发出去 + 有失败"，就回一句固定文案 —— 每轮最多一次。
  let deliveredAny = false;
  let turnFailure = false;

  const dispatch = await channelRuntime.inbound.dispatch({
    cfg,
    channel: WABA_EVO_CHANNEL_ID,
    accountId: account.accountId,
    route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
    ctxPayload,
    delivery: {
      deliver: async (payload, info) => {
        // 只发最终回复：中间态（草稿 / 流式片段）不应变成多条 WhatsApp 消息
        if (info.kind !== "final") {
          return;
        }
        const replyText = typeof payload.text === "string" ? payload.text.trim() : "";
        const mediaUrls = collectReplyMediaUrls(payload);

        // 有媒体就发媒体（文本当第一条的 caption）；一条都没发出去才降级成纯文本
        let sentAnyMedia = false;
        let captionUsed = false;
        for (const mediaUrl of mediaUrls) {
          const caption = !captionUsed && replyText !== "" ? replyText : undefined;
          const sentResult = await sendEvoMediaFromUrl({
            mediaUrl,
            ...(caption === undefined ? {} : { caption }),
            evoConfig,
            instanceNameFromHeader: params.instanceNameFromHeader,
            to: peerId,
            mediaMaxMb: account.mediaMaxMb,
            logger,
            ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
          });
          if (sentResult.ok) {
            sentAnyMedia = true;
            deliveredAny = true;
            captionUsed = caption !== undefined;
          }
        }

        if (sentAnyMedia) {
          return;
        }
        if (!replyText) {
          return;
        }
        // sendEvoText 成功即返回（失败会抛），所以走到下一行就是发出去了
        await sendEvoText({
          config: evoConfig,
          instanceNameFromHeader: params.instanceNameFromHeader,
          to: peerId,
          text: replyText,
          logger,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
        deliveredAny = true;
      },
      onError: (error) => {
        turnFailure = true;
        logger.error?.(
          `[whatsapp-evo] agent turn failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    },
    replyPipeline: {},
  });

  if (dispatch.admission.kind !== "dispatch") {
    logger.info?.(`[whatsapp-evo] channel declined the turn: ${dispatch.admission.kind}`);
    return;
  }
  if (!dispatch.dispatched) {
    logger.warn?.("[whatsapp-evo] channel accepted the turn but did not dispatch it");
    return;
  }

  // 5. 失败兜底：只在"平台明确报了失败 + 一条都没发出去"时补一句，避免打扰正常对话
  const failedCounts = dispatch.dispatchResult?.failedCounts ?? {};
  const failedSome = Object.values(failedCounts).some((n) => (n ?? 0) > 0);
  if (!deliveredAny && (turnFailure || failedSome)) {
    logger.warn?.(
      `[whatsapp-evo] turn produced no visible reply (failure=${turnFailure}, failedCounts=${JSON.stringify(
        failedCounts,
      )}), sending fallback notice`,
    );
    try {
      await sendEvoText({
        config: evoConfig,
        instanceNameFromHeader: params.instanceNameFromHeader,
        to: peerId,
        text: USER_FACING_TURN_ERROR_NOTICE,
        logger,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });
    } catch (error) {
      logger.error?.(
        `[whatsapp-evo] fallback notice failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * 算出入站这一轮要交给 agent 的正文与附件。
 *
 * 三种入站形态各自处理，且**任何失败都要有正文**——媒体取不到也必须让 AI 知道
 * "客户发了东西但读不了"，否则客户看到的是彻底静默。
 */
async function resolveInboundContent(params: {
  inbound: EvoIncomingMessage;
  account: ResolvedEvoAccount;
  logger: ChannelLogger;
  instanceNameFromHeader: string;
  fetchImpl?: typeof fetch;
}): Promise<{ body: string; mediaFacts: Array<Record<string, unknown>> }> {
  const { inbound, account, logger } = params;

  if (inbound.kind === "text") {
    return { body: inbound.message.text, mediaFacts: [] };
  }

  if (inbound.kind === "unsupported_media") {
    const isVideo = inbound.message.messageType === "videoMessage";
    return {
      body: isVideo ? MEDIA_PLACEHOLDER_VIDEO : MEDIA_PLACEHOLDER_AUDIO,
      mediaFacts: [],
    };
  }

  const media = inbound.message;
  const materialized = await materializeInboundMedia({
    message: media,
    account: {
      evoBaseUrl: account.evoBaseUrl,
      evoApiKey: account.evoApiKey,
      ...(account.evoInstanceId === undefined ? {} : { evoInstanceId: account.evoInstanceId }),
    },
    instanceName: params.instanceNameFromHeader,
    mediaMaxMb: account.mediaMaxMb,
    logger,
    saveMedia: saveMediaViaSdk,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });

  if (!materialized.ok) {
    logger.warn?.(
      `[whatsapp-evo] media unavailable wamid=${media.wamid || "unknown"} ` +
        `reason=${materialized.reason} detail=${materialized.detail}`,
    );
    return {
      body: buildMediaBody({ message: media, failure: materialized.reason }),
      mediaFacts: [],
    };
  }

  return {
    body: buildMediaBody({ message: media }),
    mediaFacts: [
      {
        path: materialized.path,
        contentType: materialized.contentType,
        kind: media.mediaKind,
        ...(media.wamid === "" ? {} : { messageId: media.wamid }),
      },
    ],
  };
}
