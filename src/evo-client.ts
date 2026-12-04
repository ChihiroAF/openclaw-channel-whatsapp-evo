/**
 * EVO（Evolution API）出站 REST 客户端 —— 纯逻辑，不依赖 openclaw SDK，可离线单测。
 *
 * 契约来源：`docs/AvatarClaw-WABA-EVO-开发文档.md` §2.5 / §3，以及 2026-09-22 对 UAT 平台的实测
 * （`GET /` 返回 `version: "2.4.0"`，即 Evolution API v2）。
 *
 * 出站请求形态（v1 直连，不经 controller 代理）：
 *
 *   POST {baseUrl}/message/sendText/{instanceName}
 *   apikey: {apiKey}
 *   Content-Type: application/json
 *   { "number": "8613800138000", "text": "..." }
 *
 * ⚠️ 两处版本差异，升级/降级 EVO 时要注意：
 *  1. **body 形态**：v2 用 `text: string`；v1（1.8.x）用 `textMessage: { text }`。
 *     本客户端按 **v2** 发送（平台已确认 2.4.0）。若将来遇到 v1，须改 `buildSendTextBody`。
 *  2. **认证头**：v2 用 `apikey`（全小写）。EVO 全局 key 可操作整个平台，
 *     所以它**只存在实例的 `channels.whatsapp-evo` 配置里**，不进代码、不进日志。
 */
import { EVO_REQUEST_TIMEOUT_MS } from "./constants.js";
import { truncate } from "./logger.js";

/** 客户端配置（由 `channels.whatsapp-evo` 配置段解析而来） */
export type EvoClientConfig = {
  /** EVO 平台基址，如 `https://ev-api.example.com`（尾部斜杠会被规范化掉） */
  baseUrl: string;
  /** EVO 平台的 apikey */
  apiKey: string;
  /** 单次请求超时，默认 `EVO_REQUEST_TIMEOUT_MS` */
  timeoutMs?: number;
  /** 可注入的 fetch（单测用） */
  fetchImpl?: typeof fetch;
};

/** 发送成功的归一化结果 */
export type EvoSendResult = {
  /** EVO 返回的消息 ID（wamid），取不到时为空串 */
  messageId: string;
  /** EVO 返回的 status 字段（通常是 `PENDING`），取不到时为空串 */
  status: string;
  /** HTTP 状态码，便于在日志里区分是"被拒"还是"网络问题" */
  httpStatus: number;
};

/**
 * EVO 请求失败。
 *
 * **刻意保留 HTTP 状态码与响应体摘要**：联调时是三个环节串联（插件 → EVO → WhatsApp），
 * 如果把错误包装成一句话，排查会变成噩梦。上层应把 `httpStatus` 与 `responseExcerpt` 原样记进日志。
 */
export class EvoClientError extends Error {
  readonly httpStatus: number;
  readonly responseExcerpt: string;
  /** 判定为超时（用于区分"EVO 慢"和"EVO 拒了"） */
  readonly timedOut: boolean;

  constructor(message: string, httpStatus: number, responseExcerpt: string, timedOut = false) {
    super(message);
    this.name = "EvoClientError";
    this.httpStatus = httpStatus;
    this.responseExcerpt = responseExcerpt;
    this.timedOut = timedOut;
  }
}

/**
 * 规范化 EVO 基址。
 *
 * - 去首尾空白、去尾部斜杠（否则会拼出 `//message/sendText`，部分网关会 404）
 * - 缺协议时补 `https://`（配置里手填地址最容易漏这个）
 * - 校验必须是 http/https 且能被 `URL` 解析，非法值**尽早抛错**（而不是等到发消息时才失败）
 */
export function normalizeEvoBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("evoBaseUrl is empty (expected e.g. https://ev-api.example.com)");
  }

  // ⚠️ 必须在"补协议"之前拦：否则 `ftp://host` 会被补成 `https://ftp://host`，
  // 而 WHATWG URL 会把它解析成一个"合法"的 `https://ftp//host`（host=ftp、path=//host），
  // 于是拼写错误被静默吞掉，直到发消息失败才暴露。
  const explicitScheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1];
  if (explicitScheme !== undefined && !/^https?$/i.test(explicitScheme)) {
    throw new Error(`evoBaseUrl must be http(s), got scheme: ${explicitScheme}:`);
  }

  const withScheme = explicitScheme === undefined ? `https://${trimmed}` : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`evoBaseUrl is not a valid URL: ${truncate(raw, 120)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`evoBaseUrl must be http(s), got: ${parsed.protocol}`);
  }
  // 保留 path（EVO 可能部署在子路径下），只去掉尾部斜杠
  return parsed.toString().replace(/\/+$/, "");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** EVO v2 的 sendText body（v1 是 `textMessage: { text }`，见文件头注释） */
export function buildSendTextBody(number: string, text: string): Record<string, unknown> {
  return { number, text };
}

/**
 * 从 EVO 响应体里尽力取字段。
 * 各版本字段名不一致，按 `key.id` → `id` → `messageId` 依次尝试，取不到返回空串。
 */
export function extractEvoMessageId(responseBody: unknown): string {
  const root = asRecord(responseBody);
  if (root === undefined) {
    return "";
  }
  const fromKey = asString(asRecord(root["key"])?.["id"]);
  if (fromKey !== undefined && fromKey !== "") {
    return fromKey;
  }
  for (const field of ["id", "messageId"] as const) {
    const value = asString(root[field]);
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  // EVO v2 某些版本把结果包在 data 里
  const nested = asRecord(root["data"]);
  if (nested !== undefined) {
    return extractEvoMessageId(nested);
  }
  return "";
}

/** 从 EVO 响应体里取 status（取不到返回空串） */
export function extractEvoStatus(responseBody: unknown): string {
  const root = asRecord(responseBody);
  const direct = asString(root?.["status"]);
  if (direct !== undefined && direct !== "") {
    return direct;
  }
  const nested = asString(asRecord(root?.["data"])?.["status"]);
  return nested ?? "";
}

/**
 * 出站号码规范化：去掉 `+`、空格、连字符、`@s.whatsapp.net` 后缀与 `:设备位`。
 *
 * ⚠️ **这里刻意不校验位数**（位数区间见 `constants.ts` 的
 * `WHATSAPP_NUMBER_MIN_DIGITS` / `WHATSAPP_NUMBER_MAX_DIGITS`，那一层由
 * `channel.ts` 的 `normalizeWabaEvoTarget` 在**目标串解析阶段**负责）。
 * 原因：本函数的输入是"已经确定是号码"的东西，而群 JID（`…-123456@g.us`）的号码段
 * 本身也是纯数字、位数会超过上限 —— 靠位数拦不住群 JID。
 * 群消息由 `payload.ts` 在更早一步按 `@g.us` 后缀丢弃
 * （`evo-client.test.ts` 有一条断言把这个行为锁住了）。
 */
export function toEvoNumber(raw: string): string | undefined {
  const stripped = raw.trim().split("@")[0]?.split(":")[0] ?? "";

  // BSUID（`MY.1927652005264158`）必须**原样**回传：
  // 它是 Meta 的业务范围用户 ID，削掉国家前缀就变成了另一个（不存在的）号码。
  // 2026-12-04 线上：客户用 BSUID 发消息，入库被丢 + 出站也会被削错，两个坑一起修。
  if (/^[A-Z]{2}\.\d{6,}$/.test(stripped)) {
    return stripped;
  }

  const digits = stripped.replace(/[^\d]/g, "");
  return /^\d+$/.test(digits) && digits !== "" ? digits : undefined;
}

export class EvoClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: EvoClientConfig) {
    this.baseUrl = normalizeEvoBaseUrl(config.baseUrl);
    this.apiKey = config.apiKey.trim();
    if (this.apiKey === "") {
      throw new Error("evoApiKey is empty (required for EVO outbound requests)");
    }
    this.timeoutMs = config.timeoutMs ?? EVO_REQUEST_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  /** 供日志用的基址（不含凭据） */
  get target(): string {
    return this.baseUrl;
  }

  /**
   * 发送文本消息。
   *
   * @param instanceName EVO 侧实例名（= controller 转发的 `X-Evo-Instance` 头；**不是** claw 的 instanceId 之外的猜测值）
   * @param number 客户号码（纯数字国际格式，调用方先过 `toEvoNumber`）
   * @param text 回复正文
   */
  async sendText(params: {
    instanceName: string;
    number: string;
    text: string;
  }): Promise<EvoSendResult> {
    const instanceName = requireInstanceName(params.instanceName, "sendText");
    const { parsed, httpStatus } = await this.postJson({
      label: "sendText",
      path: `/message/sendText/${encodeURIComponent(instanceName)}`,
      body: buildSendTextBody(params.number, params.text),
    });
    return {
      messageId: extractEvoMessageId(parsed),
      status: extractEvoStatus(parsed),
      httpStatus,
    };
  }

  /**
   * 发送媒体消息（图片 / 文档）。
   *
   * `media` 传 **base64 原文**（不带 `data:` 前缀也可以，EVO 两种都认）。
   * 为什么不用 URL：实例里的文件是本地路径，EVO 访问不到；实例也没有公网入口，
   * 给不出可回拉的地址。所以出站只能把字节塞进请求体（媒体方案 §4.2）。
   */
  async sendMedia(params: {
    instanceName: string;
    number: string;
    mediaType: EvoOutboundMediaType;
    mimetype: string;
    base64: string;
    caption?: string | undefined;
    fileName?: string | undefined;
  }): Promise<EvoSendResult> {
    const instanceName = requireInstanceName(params.instanceName, "sendMedia");
    const { parsed, httpStatus } = await this.postJson({
      label: "sendMedia",
      path: `/message/sendMedia/${encodeURIComponent(instanceName)}`,
      body: buildSendMediaBody(params),
    });
    return {
      messageId: extractEvoMessageId(parsed),
      status: extractEvoStatus(parsed),
      httpStatus,
    };
  }

  /**
   * 取入站媒体的 base64。
   *
   * ★ 这是取媒体的**主路径**：payload 里的 `url` 是端到端加密地址（带 mediaKey），
   * 直连只能拿到密文；Cloud API 模式还要 Meta token。只有 EVO 手里的凭证能解开，
   * 所以必须让它代取。
   *
   * `convertToMp4: false` —— 音频保持原始容器，不转码（本次虽不做音频，参数仍按最保守值给）。
   */
  async getMediaBase64(params: {
    instanceName: string;
    wamid: string;
  }): Promise<{ base64: string; mimetype?: string }> {
    const instanceName = requireInstanceName(params.instanceName, "getBase64FromMediaMessage");
    if (params.wamid.trim() === "") {
      throw new EvoClientError(
        "getBase64FromMediaMessage requires a non-empty message id (wamid)",
        0,
        "",
      );
    }
    const { parsed } = await this.postJson({
      label: "getBase64FromMediaMessage",
      path: `/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`,
      body: { message: { key: { id: params.wamid } }, convertToMp4: false },
    });
    const base64 = extractMediaBase64(parsed);
    if (base64 === undefined) {
      throw new EvoClientError(
        "getBase64FromMediaMessage returned no base64 payload",
        200,
        truncate(JSON.stringify(parsed ?? null)),
      );
    }
    const mimetype = extractMediaMimetype(parsed);
    return { base64, ...(mimetype === undefined ? {} : { mimetype }) };
  }

  /**
   * 统一的 POST + 错误归一。
   *
   * 抽出来的理由：三个端点（sendText / sendMedia / getBase64）的错误分类必须一致 ——
   * 上层靠 `EvoClientError.httpStatus` 与 `timedOut` 区分"EVO 拒了"还是"网络慢"，
   * 各写一份迟早漂移。
   */
  private async postJson(params: {
    label: string;
    path: string;
    body: unknown;
  }): Promise<{ parsed: unknown; httpStatus: number; rawBody: string }> {
    const url = `${this.baseUrl}${params.path}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: this.apiKey,
        },
        body: JSON.stringify(params.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const reason = error instanceof Error ? error.message : String(error);
      throw new EvoClientError(
        timedOut
          ? `EVO ${params.label} timed out after ${this.timeoutMs}ms`
          : `EVO ${params.label} request failed: ${reason}`,
        0,
        "",
        timedOut,
      );
    }

    const rawBody = await response.text();

    if (!response.ok) {
      throw new EvoClientError(
        `EVO ${params.label} rejected with HTTP ${response.status}`,
        response.status,
        truncate(rawBody),
      );
    }

    let parsed: unknown;
    try {
      parsed = rawBody.trim() === "" ? undefined : JSON.parse(rawBody);
    } catch {
      // 2xx + 非 JSON 响应体：不视为失败（消息可能已发出），但 messageId 取不到
      parsed = undefined;
    }

    // ⚠️ EVO 会把**上游 Meta 的错误**包在 2xx 里返回。2026-11-27 实测：
    //   POST /message/sendText → HTTP 201，body = {"message":"Authentication Error","code":190,"type":"OAuthException"}
    // 只判 `response.ok` 就会把它当成"发送成功"并记 debug 日志，实际一条都没发出去 —— 典型的静默假成功。
    // 因此 2xx 也要扫一遍 body。
    const bodyFailure = detectEvoBodyFailure(parsed);
    if (bodyFailure !== undefined) {
      throw new EvoClientError(
        `EVO ${params.label} returned an error inside a ${response.status} response: ${bodyFailure}`,
        response.status,
        truncate(rawBody),
      );
    }

    return { parsed, httpStatus: response.status, rawBody };
  }
}

/**
 * 从 2xx 的响应体里识别"其实是错误"的载荷。
 *
 * 覆盖三种实测/已知形态：
 *  1. `{"message":"Authentication Error","code":190,"type":"OAuthException"}`（Meta 透传，实测）
 *  2. `{"status":400,"error":"Bad Request","response":{"message":["..."]}}`（EVO 自身错误）
 *  3. `{"error":"..."}` / `{"error":{"message":"..."}}`
 *
 * 返回一句可读原因；判定为正常响应时返回 undefined。
 */
export function detectEvoBodyFailure(parsed: unknown): string | undefined {
  const root = asRecord(parsed);
  if (root === undefined) {
    return undefined;
  }

  // 形态 1：Meta 的错误码。
  //
  // ⚠️ 不能用 `code >= 400` 判断：Meta 的错误码**不是 HTTP 状态**，190（token 失效）、
  // 131030（收件人不在白名单）、131047（超出 24h 窗口）都小于 400；
  // 反过来 `code: 200` 这种"成功码"也不该被当成错误。
  // 判据 = ①响应里没有消息 ID（成功的 sendText/sendMedia 一定带 `key.id`/`id`）
  //        + ②code 不在 2xx 区间。
  const code = root["code"];
  if (typeof code === "number" && code >= 200 && code < 300) {
    return undefined;
  }
  if (typeof code === "number" && !hasMessageId(root)) {
    const message = asString(root["message"]) ?? "";
    const type = asString(root["type"]) ?? "";
    return [`code=${code}`, message, type].filter((s) => s !== "").join(" ");
  }

  // 形态 2：EVO 的 status 字段（正常响应里通常是 201/200 或字符串 "PENDING"）
  const status = root["status"];
  if (typeof status === "number" && status >= 400) {
    const err = asString(root["error"]) ?? "";
    const detail = extractEvoErrorMessage(root["response"]);
    return [`status=${status}`, err, detail].filter((s) => s !== "").join(" ");
  }

  // 形态 3：error 字段
  const error = root["error"];
  if (typeof error === "string" && error.trim() !== "") {
    return error.trim();
  }
  const errorRecord = asRecord(error);
  if (errorRecord !== undefined) {
    const message = asString(errorRecord["message"]) ?? JSON.stringify(errorRecord);
    return message.slice(0, 200);
  }

  return undefined;
}

/** 响应里是否带消息 ID（成功发送的判据） */
function hasMessageId(root: Record<string, unknown>): boolean {
  const fromKey = asRecord(root["key"])?.["id"];
  return typeof fromKey === "string" && fromKey !== "" ? true : typeof root["id"] === "string";
}

/** 取 `response.message`（可能是字符串数组）里的第一条 */
function extractEvoErrorMessage(response: unknown): string {
  const record = asRecord(response);
  const message = record?.["message"];
  if (typeof message === "string") {
    return message;
  }
  if (Array.isArray(message) && typeof message[0] === "string") {
    return message[0];
  }
  return "";
}

/** 出站媒体类型（EVO 的 mediatype 取值；视频本次不做） */
export type EvoOutboundMediaType = "image" | "document";

/**
 * 组装 sendMedia 的 body。
 *
 * ⚠️ 三个容易踩的点（媒体方案 §2.1）：
 *  1. `mediatype` 是**顶级小写字段**（v1 的 `mediaMessage` 嵌套写法已废弃）
 *  2. `mimetype` 必须与 `mediatype` 自洽，否则接口 200 但客户端不显示
 *  3. 文档必须带 `fileName`，否则 WhatsApp 侧展示异常
 */
export function buildSendMediaBody(params: {
  number: string;
  mediaType: EvoOutboundMediaType;
  mimetype: string;
  base64: string;
  caption?: string | undefined;
  fileName?: string | undefined;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    number: params.number,
    mediatype: params.mediaType,
    mimetype: params.mimetype,
    media: params.base64,
  };
  if (params.caption !== undefined && params.caption.trim() !== "") {
    body["caption"] = params.caption;
  }
  if (params.fileName !== undefined && params.fileName.trim() !== "") {
    body["fileName"] = params.fileName;
  }
  return body;
}

/** 从 getBase64FromMediaMessage 的响应里取 base64（兼容 `data.base64` 嵌套） */
export function extractMediaBase64(responseBody: unknown): string | undefined {
  const root = asRecord(responseBody);
  const direct = asString(root?.["base64"]);
  if (direct !== undefined && direct !== "") {
    return direct;
  }
  const nested = asString(asRecord(root?.["data"])?.["base64"]);
  return nested !== undefined && nested !== "" ? nested : undefined;
}

/** 从响应里取 mimetype（有的版本叫 `mediaType`） */
export function extractMediaMimetype(responseBody: unknown): string | undefined {
  const root = asRecord(responseBody);
  for (const value of [root?.["mimetype"], root?.["mediaType"], asRecord(root?.["data"])?.["mimetype"]]) {
    const text = asString(value);
    if (text !== undefined && text.trim() !== "") {
      return text.trim();
    }
  }
  return undefined;
}

/** 实例名必填校验：静默用错实例的后果是"把消息发到别人的号码上"，比失败严重得多 */
function requireInstanceName(raw: string, label: string): string {
  const instanceName = raw.trim();
  if (instanceName === "") {
    throw new Error(
      `EVO instance name is missing for ${label} (no X-Evo-Instance header and no evoInstanceId in config)`,
    );
  }
  return instanceName;
}
