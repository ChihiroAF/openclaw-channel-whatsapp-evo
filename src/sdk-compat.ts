/**
 * 跨版本兼容层：**能力探测 + 就近回退**，不判断版本号。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这一层
 * ═══════════════════════════════════════════════════════════════════════════
 * 本插件原先按 OpenClaw 9.4 的 SDK 面写死了几个符号，其中**有 3 个在 7.1 上根本不存在**
 * （另有 1 个是运行时对象上的成员，见下表最后两行）。
 * 而 ESM 的**具名导入是链接期校验**的：
 *
 *     import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
 *
 * 缺名不是"调用时报 undefined"，而是模块**还没开始执行**就抛
 * `SyntaxError: The requested module … does not provide an export named 'channelReadyPatch'`
 * ⇒ **整个插件加载不起来**（现象是渠道压根不出现，而不是报个错还能跑）。
 *
 * 修法：改成 `import * as sdk`（**命名空间导入只要求"模块存在"，不要求"成员存在"**），
 * 然后在运行时查表 —— 有宿主原生的就用原生的，没有才回退到本地等价实现。
 *
 * ★ **9.4 走的一律是"原生"那条路**，与改动前**逐字节相同**；回退分支在 9.4 上是死代码。
 *   所以这层不改变 9.4 的任何行为（这是设计目标，不是测试结论）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 三版实测差异（2026-10-08，依据：7.1/8.2 的 npm 产物 + 9.4 的源码仓库）
 * ═══════════════════════════════════════════════════════════════════════════
 * | 符号                                          | 7.1 | 8.2 | 9.4 | 子路径            |
 * |-----------------------------------------------|-----|-----|-----|-------------------|
 * | `channelReadyPatch` / `channelStoppedPatch`    | ❌  | ✅  | ✅  | gateway-runtime   |
 * | `createConnectedChannelStatusPatch`（旧名）    | ✅  | ✅  | ✅  | gateway-runtime   |
 * | `resolveChannelInboundRouteEnvelope`           | ❌  | ✅  | ✅  | channel-inbound   |
 * | `resolveInboundRouteEnvelopeBuilderWithRuntime`| ✅  | ✅  | ✅  | inbound-envelope  |
 * | `channelRuntime.inbound.dispatch`              | ❌  | ✅  | ✅  | （运行时对象属性）|
 * | `channelRuntime.inbound.dispatchReply`         | ✅  | ✅  | ✅  | （运行时对象属性）|
 *
 * ⚠️ 判据是"**这个符号在不在**"，**不是 `openclaw --version`**：
 * 版本号与能力不是一一对应，白名单会过期（平台侧 `Upgrade.PostStartVersions` 就是同类隐患）。
 *
 * ⚠️ 反向教训（这层为什么必须收口在一个文件里）：旧写法里第 5 行那类问题，
 * 插件自带的 `scripts/verify-sdk-symbols.mjs` **查不出来** —— 它①只认具名导入
 * （改成命名空间导入后反而会从门禁里消失）②默认只对着 **9.4 一套源码**核对，
 * 所以"符号全绿"从来只说明 9.4 没问题。该脚本已同步改成多版本 + 支持命名空间导入。
 */
import * as channelInboundSdk from "openclaw/plugin-sdk/channel-inbound";
import * as gatewayRuntimeSdk from "openclaw/plugin-sdk/gateway-runtime";
import * as inboundEnvelopeSdk from "openclaw/plugin-sdk/inbound-envelope";

import type { ChannelLogger } from "./logger.js";

type AnyRecord = Record<string, unknown>;
type AnyFn = (...args: never[]) => unknown;

/** 渠道运行时的最小面（即 `PluginRuntime["channel"]`），只声明兼容层真正用到的东西 */
export type CompatChannelRuntime = {
  inbound?: AnyRecord;
  session?: AnyRecord;
  reply?: AnyRecord;
  routing?: AnyRecord;
};

/** 入站会话路由信息（`ResolvedAgentRoute` 的最小子集） */
export type CompatResolvedRoute = {
  agentId: string;
  sessionKey: string;
  accountId?: string;
  dmScope?: string;
};

/** 入站信封构造器：入参形状 7.1/9.4 一致 */
export type CompatEnvelopeBuilder = (input: {
  channel: string;
  from: string;
  body: string;
  timestamp?: number;
}) => string;

export type CompatRouteEnvelope = {
  route: CompatResolvedRoute;
  buildEnvelope: CompatEnvelopeBuilder;
};

/**
 * 一次 turn 的派发结果（`ChannelTurnResult` 的最小子集）。
 * 这个形状 **7.1 与 9.4 一致**，所以调用方可以照常判 `admission.kind` / `dispatched`。
 */
export type CompatTurnResult = {
  admission?: { kind: string; reason?: string };
  dispatched?: boolean;
  [key: string]: unknown;
};

// ───────────────────────────────────────────────────────────────────────────
// 探测工具
// ───────────────────────────────────────────────────────────────────────────

/** 从模块命名空间/运行时对象上取一个函数成员；不存在或不是函数都返回 undefined */
function probeFunction(holder: unknown, name: string): AnyFn | undefined {
  const value = (holder as AnyRecord | undefined)?.[name];
  return typeof value === "function" ? (value as AnyFn) : undefined;
}

/**
 * 回退留痕（每个 key 只报一次，避免刷屏）。
 *
 * 为什么必须留痕：静默降级最危险 —— 线上出问题时无法回溯"到底跑了哪一级、为什么"。
 * 这里用 warn 级别，因为"宿主少了个能力"是值得被运维看见的事实。
 */
const reportedFallbacks = new Set<string>();

function reportFallback(logger: ChannelLogger | undefined, key: string, message: string): void {
  if (reportedFallbacks.has(key)) {
    return;
  }
  reportedFallbacks.add(key);
  const sink = logger ?? console;
  sink.warn?.(`[whatsapp-evo][compat] ${message}`);
}

// ───────────────────────────────────────────────────────────────────────────
// 1) 渠道状态补丁
// ───────────────────────────────────────────────────────────────────────────

/**
 * 「就绪」状态补丁。
 *
 * - 9.4+：直接用宿主的 `channelReadyPatch(extras)`（**与改动前完全相同**）
 * - 7.1：宿主没有这个工厂（只有更弱的 `createConnectedChannelStatusPatch`，它只给
 *   `{connected,lastConnectedAt,lastEventAt}`，**缺 `running` / `lifecycle`，不能当替身**），
 *   所以这里按 9.4 的字段形状本地构造一份。
 *   字段依据：9.4 `src/gateway/channel-status-patches.ts` 的 `ReadyChannelStatusPatch`。
 */
export function channelReadyPatchCompat(
  extras: AnyRecord,
  logger?: ChannelLogger,
): AnyRecord {
  const native = probeFunction(gatewayRuntimeSdk, "channelReadyPatch");
  if (native !== undefined) {
    return (native as (e: AnyRecord) => AnyRecord)(extras);
  }
  reportFallback(
    logger,
    "channelReadyPatch",
    "宿主没有 channelReadyPatch（<8.x 的 SDK），改用本地等价实现；" +
      "渠道状态字段与 9.4 保持一致。",
  );
  return {
    running: true,
    connected: true,
    lifecycle: "ready",
    lastConnectedAt: Date.now(),
    lastError: null,
    terminalDisconnect: undefined,
    ...extras,
  };
}

/**
 * 「已停止」状态补丁。回退原因同上。
 * 字段依据：9.4 `src/gateway/channel-status-patches.ts` 的 `StoppedChannelStatusPatch`。
 */
export function channelStoppedPatchCompat(
  extras: AnyRecord,
  logger?: ChannelLogger,
): AnyRecord {
  const native = probeFunction(gatewayRuntimeSdk, "channelStoppedPatch");
  if (native !== undefined) {
    return (native as (e: AnyRecord) => AnyRecord)(extras);
  }
  reportFallback(
    logger,
    "channelStoppedPatch",
    "宿主没有 channelStoppedPatch（<8.x 的 SDK），改用本地等价实现。",
  );
  return {
    running: false,
    connected: false,
    lifecycle: "stopped",
    ...extras,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 2) 入站路由 + 信封
// ───────────────────────────────────────────────────────────────────────────

/**
 * 解析入站路由并拿到信封构造器。
 *
 * - 9.4+：`resolveChannelInboundRouteEnvelope({cfg,channel,accountId,peer})`
 *   —— 便利版本，内部自动用核心自己的 routing/session/reply 助手（**原路不变**）
 * - 7.1：没有这个便利版本（`channel-inbound` 子路径下查无此名），
 *   改用**同一个 `inbound-envelope` 子路径**里的 `resolveInboundRouteEnvelopeBuilderWithRuntime`：
 *   入参多一个 `runtime`，而宿主的 `PluginRuntime["channel"]` 恰好提供了它需要的
 *   `{routing.resolveAgentRoute, session.resolveStorePath, session.readSessionUpdatedAt,
 *     reply.resolveEnvelopeFormatOptions, reply.formatAgentEnvelope}`
 *   ⇒ 直接把它传进去即可，**不需要自己实现路由/会话/信封逻辑**。
 *
 * ⚠️ 还有一处形状差异必须在这里抹平：7.1 的 `buildEnvelope` 返回
 * `{storePath, body}`，而 9.4 直接返回信封字符串。这里统一成字符串。
 */
export function resolveInboundRouteEnvelopeCompat(params: {
  cfg: unknown;
  channel: string;
  accountId: string;
  peer: { kind: "direct"; id: string };
  runtime: CompatChannelRuntime;
  logger?: ChannelLogger;
}): CompatRouteEnvelope {
  const { cfg, channel, accountId, peer, runtime, logger } = params;

  const nativeResolve = probeFunction(channelInboundSdk, "resolveChannelInboundRouteEnvelope");
  if (nativeResolve !== undefined) {
    const resolved = (nativeResolve as (p: AnyRecord) => AnyRecord)({
      cfg,
      channel,
      accountId,
      peer,
    });
    return {
      route: resolved.route as CompatResolvedRoute,
      buildEnvelope: resolved.buildEnvelope as CompatEnvelopeBuilder,
    };
  }

  // sdk-required: resolveInboundRouteEnvelopeBuilderWithRuntime
  // ↑ 这一条**不是真回退**：它是"两条路都没有就彻底没法工作"的那条兜底，
  //   所以要让门禁把它当**必须存在**（`scripts/verify-sdk-symbols.mjs` 认这行注释）。
  const withRuntime = probeFunction(
    inboundEnvelopeSdk,
    "resolveInboundRouteEnvelopeBuilderWithRuntime",
  );
  if (withRuntime === undefined) {
    // 两个都没有 ⇒ 明确报错，不静默降级（静默只会变成"消息全丢"）
    throw new Error(
      "whatsapp-evo: neither resolveChannelInboundRouteEnvelope (openclaw/plugin-sdk/channel-inbound) " +
        "nor resolveInboundRouteEnvelopeBuilderWithRuntime (openclaw/plugin-sdk/inbound-envelope) " +
        "is available on this OpenClaw build; cannot route inbound messages.",
    );
  }

  reportFallback(
    logger,
    "resolveInboundRouteEnvelope",
    "宿主没有 resolveChannelInboundRouteEnvelope（<8.x 的 SDK），改走 " +
      "inbound-envelope 的 resolveInboundRouteEnvelopeBuilderWithRuntime（含 runtime 助手）。",
  );

  const resolved = (withRuntime as (p: AnyRecord) => AnyRecord)({
    cfg,
    channel,
    accountId,
    peer,
    runtime,
  });
  const rawBuildEnvelope = resolved.buildEnvelope as (input: AnyRecord) => unknown;

  return {
    route: resolved.route as CompatResolvedRoute,
    // 归一化：7.1 返回 {storePath, body}，9.4 返回字符串
    buildEnvelope: (input) => {
      const out = rawBuildEnvelope(input as unknown as AnyRecord);
      if (typeof out === "string") {
        return out;
      }
      const body = (out as { body?: unknown } | null | undefined)?.body;
      return typeof body === "string" ? body : "";
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 3) 入站派发
// ───────────────────────────────────────────────────────────────────────────

export type CompatDispatchParams = {
  runtime: CompatChannelRuntime;
  cfg: unknown;
  channel: string;
  accountId: string;
  route: CompatResolvedRoute;
  ctxPayload: unknown;
  delivery: AnyRecord;
  replyPipeline?: AnyRecord;
  logger?: ChannelLogger;
};

/**
 * 把一条已组装好的 turn 交给 agent，返回 `ChannelTurnResult`
 * （`{admission:{kind}, dispatched, ctxPayload?, routeSessionKey?, dispatchResult?}`，
 *  这个返回形状 7.1 与 9.4 一致，调用方可以照常判 `admission.kind` / `dispatched`）。
 *
 * - 9.4+：`runtime.inbound.dispatch(plan)` —— 「routed 派发」，
 *   **会话接线（session wiring）由核心自己做**（**原路不变**）
 * - 7.1：没有 `dispatch`，只有 `dispatchReply`（「assembled 派发」），
 *   它要求调用方**自己把 turn 组装齐**：`agentId` / `routeSessionKey` / `storePath` /
 *   `recordInboundSession` / `dispatchReplyWithBufferedBlockDispatcher`。
 *   这 4 个助手在 7.1 的 `PluginRuntime["channel"]` 上都有
 *   （`session.resolveStorePath` / `session.recordInboundSession` /
 *     `reply.dispatchReplyWithBufferedBlockDispatcher`），直接取用即可，
 *   **不自己实现会话/派发逻辑**（那正是最容易做错的部分）。
 */
export async function dispatchInboundTurnCompat(
  params: CompatDispatchParams,
): Promise<CompatTurnResult> {
  const { runtime, cfg, channel, accountId, route, ctxPayload, delivery, logger } = params;

  const inbound = runtime?.inbound;
  const dispatch = probeFunction(inbound, "dispatch");
  if (dispatch !== undefined) {
    return (await (dispatch as (p: AnyRecord) => Promise<CompatTurnResult>)({
      cfg,
      channel,
      accountId,
      route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
      ctxPayload,
      delivery,
      ...(params.replyPipeline === undefined ? {} : { replyPipeline: params.replyPipeline }),
    })) as CompatTurnResult;
  }

  const dispatchReply = probeFunction(inbound, "dispatchReply");
  if (dispatchReply === undefined) {
    throw new Error(
      "whatsapp-evo: neither channelRuntime.inbound.dispatch nor channelRuntime.inbound.dispatchReply " +
        "is available on this OpenClaw build; cannot dispatch the agent turn.",
    );
  }

  const resolveStorePath = probeFunction(runtime?.session, "resolveStorePath");
  const recordInboundSession = probeFunction(runtime?.session, "recordInboundSession");
  const dispatchReplyWithBufferedBlockDispatcher = probeFunction(
    runtime?.reply,
    "dispatchReplyWithBufferedBlockDispatcher",
  );
  if (
    resolveStorePath === undefined ||
    recordInboundSession === undefined ||
    dispatchReplyWithBufferedBlockDispatcher === undefined
  ) {
    throw new Error(
      "whatsapp-evo: host lacks inbound.dispatch and the session/reply helpers needed to assemble a " +
        "legacy turn (session.resolveStorePath / session.recordInboundSession / " +
        "reply.dispatchReplyWithBufferedBlockDispatcher); cannot dispatch the agent turn.",
    );
  }

  reportFallback(
    logger,
    "inbound.dispatch",
    "宿主没有 channelRuntime.inbound.dispatch（<8.x 的 SDK），改走 inbound.dispatchReply " +
      "并在插件侧补齐 agentId/routeSessionKey/storePath/recordInboundSession/dispatcher。",
  );

  const cfgRecord = cfg as AnyRecord | undefined;
  const sessionStore = (cfgRecord?.session as AnyRecord | undefined)?.store;

  const assembled: AnyRecord = {
    cfg,
    channel,
    accountId,
    agentId: route.agentId,
    routeSessionKey: route.sessionKey,
    storePath: (resolveStorePath as (store: unknown, opts: AnyRecord) => string)(sessionStore, {
      agentId: route.agentId,
    }),
    ctxPayload,
    recordInboundSession,
    dispatchReplyWithBufferedBlockDispatcher,
    delivery,
    ...(params.replyPipeline === undefined ? {} : { replyPipeline: params.replyPipeline }),
  };

  return (await (dispatchReply as (p: AnyRecord) => Promise<CompatTurnResult>)(
    assembled,
  )) as CompatTurnResult;
}
