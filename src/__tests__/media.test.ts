import assert from "node:assert/strict";
import test from "node:test";

import { WHATSAPP_IMAGE_MAX_BYTES } from "../constants.js";
import { buildSendMediaBody, EvoClient } from "../evo-client.js";
import type { ChannelLogger } from "../logger.js";
import {
  buildMediaBody,
  decodeMediaBase64,
  materializeInboundMedia,
  resolveMediaLimitBytes,
  resolveOutboundMediaLimitBytes,
  type SaveMediaFn,
  detectMediaSignature,
} from "../media.js";
import { resolveOutboundMediaType } from "../outbound.js";
import type { EvoMediaMessage } from "../payload.js";

const logger: ChannelLogger = {};

type Captured = { url: string; init: RequestInit | undefined };

function captureFetch(
  responder: () => Response | Promise<Response>,
  captured: Captured[],
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    captured.push({ url: String(input), init });
    return await responder();
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function imageMessage(overrides: Partial<EvoMediaMessage> = {}): EvoMediaMessage {
  return {
    wamid: "wamid.IMG",
    remoteJid: "8613800138000@s.whatsapp.net",
    senderNumber: "8613800138000",
    senderKind: "phone",
    senderName: "客户甲",
    messageType: "imageMessage",
    mediaKind: "image",
    caption: "",
    ...overrides,
  };
}

function documentMessage(overrides: Partial<EvoMediaMessage> = {}): EvoMediaMessage {
  return {
    ...imageMessage(),
    wamid: "wamid.DOC",
    messageType: "documentMessage",
    mediaKind: "document",
    fileName: "报价单.pdf",
    mimetype: "application/pdf",
    ...overrides,
  };
}

/** 记录落盘调用的假实现 */
function makeSaver(): {
  saver: SaveMediaFn;
  calls: Array<{ size: number; contentType: string; maxBytes: number; name?: string }>;
} {
  const calls: Array<{ size: number; contentType: string; maxBytes: number; name?: string }> = [];
  const saver: SaveMediaFn = async (params) => {
    calls.push({
      size: params.buffer.length,
      contentType: params.contentType,
      maxBytes: params.maxBytes,
      ...(params.originalFilename === undefined ? {} : { name: params.originalFilename }),
    });
    return { path: "/media/inbound/saved.jpg", size: params.buffer.length };
  };
  return { saver, calls };
}

test("媒体上限：图片受 WhatsApp 自身 5MB 限制，配 20MB 也不会变大", () => {
  assert.equal(resolveMediaLimitBytes("image", 20), WHATSAPP_IMAGE_MAX_BYTES);
  assert.equal(resolveMediaLimitBytes("image", 2), 2 * 1024 * 1024);
  assert.equal(resolveMediaLimitBytes("document", 20), 20 * 1024 * 1024);
  // 文档配超过 100MB 时以平台上限为准
  assert.equal(resolveMediaLimitBytes("document", 200), 100 * 1024 * 1024);
});

test("出站上限按 0.75 收缩，给 base64 膨胀留余量", () => {
  assert.equal(
    resolveOutboundMediaLimitBytes("document", 20),
    Math.floor(20 * 1024 * 1024 * 0.75),
  );
});

test("decodeMediaBase64 兼容 data: 前缀、空白与非法输入", () => {
  const plain = Buffer.from("hello").toString("base64");
  assert.equal(decodeMediaBase64(plain)?.toString(), "hello");
  assert.equal(decodeMediaBase64(`data:image/png;base64,${plain}`)?.toString(), "hello");
  assert.equal(decodeMediaBase64(`  ${plain.slice(0, 4)}\n ${plain.slice(4)}`)?.toString(), "hello");
  assert.equal(decodeMediaBase64(""), undefined);
});

test("buildMediaBody：有 caption 用 caption，没有则用占位文案（不给空 body）", () => {
  assert.equal(buildMediaBody({ message: imageMessage({ caption: "帮我看看" }) }), "帮我看看");
  assert.equal(buildMediaBody({ message: imageMessage() }), "客户发来一张图片");
  assert.equal(
    buildMediaBody({ message: documentMessage() }),
    "客户发来一个文档：报价单.pdf",
  );
  assert.equal(
    buildMediaBody({ message: documentMessage({ fileName: undefined }) }),
    "客户发来一个文档",
  );
});

test("buildMediaBody：失败时追加一句可解释的说明，避免 AI 假装看过", () => {
  const tooLarge = buildMediaBody({ message: imageMessage(), failure: "too-large" });
  assert.match(tooLarge, /^客户发来一张图片\n/);
  assert.match(tooLarge, /超过大小上限/);

  const fetchFailed = buildMediaBody({ message: imageMessage(), failure: "fetch-failed" });
  assert.match(fetchFailed, /无法读取/);
});


/** 造一段带合法 PDF 文件头的字节（文档类走签名校验的另一分支） */
function pdfBytes(size: number, fill = 3): Buffer {
  const head = Buffer.from("%PDF-1.4\n", "ascii");
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), fill)]);
}

/** 造一段带合法 JPEG 文件头的字节：签名校验会拦"类型不符"的坏字节 */
function jpegBytes(size: number, fill = 7): Buffer {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), fill)]);
}

test("materializeInboundMedia：内联 base64 直接用，不发额外请求", async () => {
  const { saver, calls } = makeSaver();
  const captured: Captured[] = [];
  const buffer = jpegBytes(1024, 7);

  const result = await materializeInboundMedia({
    message: imageMessage({ inlineBase64: buffer.toString("base64"), mimetype: "image/jpeg" }),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
    fetchImpl: captureFetch(() => jsonResponse({}), captured),
  });

  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  assert.equal(result.source, "inline");
  assert.equal(result.contentType, "image/jpeg");
  assert.equal(captured.length, 0, "内联 base64 不应触发 EVO 请求");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.size, 1024);
  assert.equal(calls[0]!.maxBytes, WHATSAPP_IMAGE_MAX_BYTES);
});

test("materializeInboundMedia：fileLength 超限时**不下载**直接判 too-large", async () => {
  const { saver, calls } = makeSaver();
  const captured: Captured[] = [];

  const result = await materializeInboundMedia({
    message: imageMessage({ fileLengthBytes: 6 * 1024 * 1024 }),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
    fetchImpl: captureFetch(() => jsonResponse({}), captured),
  });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.reason : "", "too-large");
  assert.equal(captured.length, 0, "超限时不该发请求");
  assert.equal(calls.length, 0, "超限时不该落盘");
});

test("materializeInboundMedia：无内联时回查 EVO（主路径），请求体带 wamid", async () => {
  const { saver, calls } = makeSaver();
  const captured: Captured[] = [];
  const buffer = pdfBytes(2048, 3);

  const result = await materializeInboundMedia({
    message: documentMessage(),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-abc",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
    fetchImpl: captureFetch(
      () => jsonResponse({ base64: buffer.toString("base64"), mimetype: "application/pdf" }),
      captured,
    ),
  });

  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }
  assert.equal(result.source, "evo");
  assert.equal(captured.length, 1);
  assert.equal(
    captured[0]!.url,
    "https://evo.example.com/chat/getBase64FromMediaMessage/inst-abc",
  );
  assert.deepEqual(JSON.parse(String(captured[0]!.init?.body)), {
    message: { key: { id: "wamid.DOC" } },
    convertToMp4: false,
  });
  assert.equal(calls[0]!.name, "报价单.pdf");
  assert.equal(calls[0]!.contentType, "application/pdf");
});

test("materializeInboundMedia：EVO 返回非 2xx → fetch-failed（不抛异常）", async () => {
  const { saver, calls } = makeSaver();
  const captured: Captured[] = [];

  const result = await materializeInboundMedia({
    message: imageMessage(),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
    fetchImpl: captureFetch(() => jsonResponse({ error: "not found" }, 404), captured),
  });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.reason : "", "fetch-failed");
  assert.match(result.ok === false ? result.detail : "", /404/);
  assert.equal(calls.length, 0);
});

test("materializeInboundMedia：下载后仍然按上限再判一次（EVO 没给 fileLength 时）", async () => {
  const { saver, calls } = makeSaver();
  const captured: Captured[] = [];
  const tooBig = jpegBytes(5 * 1024 * 1024 + 1, 1);

  const result = await materializeInboundMedia({
    message: imageMessage(),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
    fetchImpl: captureFetch(
      () => jsonResponse({ base64: tooBig.toString("base64"), mimetype: "image/png" }),
      captured,
    ),
  });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.reason : "", "too-large");
  assert.equal(calls.length, 0, "超限不该落盘");
});

test("materializeInboundMedia：没有实例名时明确失败（不能猜实例）", async () => {
  const { saver } = makeSaver();

  const result = await materializeInboundMedia({
    message: imageMessage(),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "   ",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
  });

  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.detail : "", /instance name unavailable/);
});

test("materializeInboundMedia：落盘失败按 fetch-failed 降级，不抛异常", async () => {
  const result = await materializeInboundMedia({
    message: imageMessage({ inlineBase64: jpegBytes(512, 2).toString("base64") }),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: async () => {
      throw new Error("disk full");
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.reason : "", "fetch-failed");
  assert.match(result.ok === false ? result.detail : "", /disk full/);
});

test("resolveOutboundMediaType：视频/语音拒发，未知类型退回 MIME 判断", () => {
  assert.equal(resolveOutboundMediaType({ kind: "image" }), "image");
  assert.equal(resolveOutboundMediaType({ kind: "document" }), "document");
  assert.equal(resolveOutboundMediaType({ kind: "video" }), undefined);
  assert.equal(resolveOutboundMediaType({ kind: "audio" }), undefined);
  // kind 缺失时按 MIME 兜底
  assert.equal(resolveOutboundMediaType({ contentType: "image/png" }), "image");
  assert.equal(resolveOutboundMediaType({ contentType: "application/pdf" }), "document");
  assert.equal(resolveOutboundMediaType({ contentType: "video/mp4" }), undefined);
  assert.equal(resolveOutboundMediaType({}), undefined);
});

test("buildSendMediaBody：mediatype 是顶级小写字段，caption/fileName 为空时不写", () => {
  assert.deepEqual(
    buildSendMediaBody({
      number: "8613800138000",
      mediaType: "document",
      mimetype: "application/pdf",
      base64: "AAAA",
      fileName: "a.pdf",
    }),
    {
      number: "8613800138000",
      mediatype: "document",
      mimetype: "application/pdf",
      media: "AAAA",
      fileName: "a.pdf",
    },
  );

  const withBlankCaption = buildSendMediaBody({
    number: "8613800138000",
    mediaType: "image",
    mimetype: "image/png",
    base64: "AAAA",
    caption: "   ",
  });
  assert.equal("caption" in withBlankCaption, false);
});

test("EvoClient.getMediaBase64 明确报错：wamid 为空时不下发请求", async () => {
  const captured: Captured[] = [];
  const client = new EvoClient({
    baseUrl: "https://evo.example.com",
    apiKey: "k",
    fetchImpl: captureFetch(() => jsonResponse({ base64: "AAAA" }), captured),
  });

  await assert.rejects(
    () => client.getMediaBase64({ instanceName: "inst-1", wamid: "   " }),
    /non-empty message id/,
  );
  assert.equal(captured.length, 0);
});

test("EvoClient.getMediaBase64 响应没有 base64 时抛 EvoClientError", async () => {
  const captured: Captured[] = [];
  const client = new EvoClient({
    baseUrl: "https://evo.example.com",
    apiKey: "k",
    fetchImpl: captureFetch(() => jsonResponse({ message: "no media" }), captured),
  });

  await assert.rejects(
    () => client.getMediaBase64({ instanceName: "inst-1", wamid: "wamid.1" }),
    /no base64 payload/,
  );
});

// ─────────────────────────────────────────────────────────────
// 字节签名校验：坏字节必须在落盘前拦住
// 背景：2026-12-02 一张损坏的图进了会话历史，之后每一轮模型都报
// "You have uploaded an invalid image"，整个会话永久失效。
// ─────────────────────────────────────────────────────────────

test("detectMediaSignature：合法头通过，类型不符拒绝，认不出则放行", () => {
  assert.equal(detectMediaSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), "image/jpeg"), true);
  assert.equal(detectMediaSignature(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), "image/png"), true);
  assert.equal(detectMediaSignature(Buffer.from("%PDF-1.7\n", "ascii"), "application/pdf"), true);

  // 声明 jpeg 实际是 PDF 头 → 必须拒
  assert.equal(detectMediaSignature(Buffer.from("%PDF-1.7\n", "ascii"), "image/jpeg"), false);
  assert.equal(detectMediaSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), "application/pdf"), false);

  // 纯文本 / 未知类型：认不出就放行（误杀比漏放更糟）
  assert.equal(detectMediaSignature(Buffer.from("hello", "ascii"), "text/plain"), undefined);
});

test("materializeInboundMedia：字节与声明类型不符 → corrupt，且不落盘", async () => {
  const { saver, calls } = makeSaver();
  const result = await materializeInboundMedia({
    message: imageMessage({
      inlineBase64: Buffer.from("%PDF-1.7\n fake", "ascii").toString("base64"),
      mimetype: "image/jpeg",
    }),
    account: { evoBaseUrl: "https://evo.example.com", evoApiKey: "k" },
    instanceName: "inst-1",
    mediaMaxMb: 20,
    logger,
    saveMedia: saver,
  });

  assert.equal(result.ok, false);
  if (result.ok) {
    return;
  }
  assert.equal(result.reason, "corrupt");
  assert.equal(calls.length, 0, "坏字节不应落盘");
});

test("buildMediaBody：corrupt 走专用文案，提示客户重发", () => {
  const body = buildMediaBody({ message: imageMessage({}), failure: "corrupt" });
  assert.match(body, /损坏/);
  assert.match(body, /重/);
});

// ─────────────────────────────────────────────────────────────
// 出站交付凭证：核心拿到空 messageId 会判 adapter_returned_no_identity
// 并把整条回复 suppressed（客户收不到、日志却写成功）—— 2026-12-02 实际踩到。
// ─────────────────────────────────────────────────────────────
test("resolveMediaMessageId：EVO 给了就透传，没给就合成非空 id", async () => {
  const { resolveMediaMessageId } = await import("../message-id.js");
  assert.equal(resolveMediaMessageId("wamid.ABC123"), "wamid.ABC123");
  assert.equal(resolveMediaMessageId("  wamid.TRIM  "), "wamid.TRIM");

  const synthesized = resolveMediaMessageId("");
  assert.ok(synthesized.length > 0, "空 id 必须合成出非空值");
  assert.match(synthesized, /^evo-media-/);
  assert.notEqual(synthesized, resolveMediaMessageId(""), "每次应不同，避免核心做去重误判");
});
