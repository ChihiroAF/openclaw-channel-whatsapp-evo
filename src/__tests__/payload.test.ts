import assert from "node:assert/strict";
import test from "node:test";

import {
  extractTimestampSeconds,
  isMessageUpsertEvent,
  normalizeEvoEventName,
  normalizeWhatsAppNumber,
  parseEvoWebhook,
  parseFileLengthBytes,
  resolveMessageType,
} from "../payload.js";

/** Evolution v1 形态：event 大写、instance 是对象、messageType 明确声明 */
function v1Payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: "MESSAGES_UPSERT",
    instance: { instanceId: "inst-1", instanceName: "inst-1" },
    data: {
      key: {
        id: "wamid.V1",
        remoteJid: "8613800138000@s.whatsapp.net",
        fromMe: false,
      },
      pushName: "客户甲",
      message: { conversation: "你好" },
      messageType: "conversation",
      messageTimestamp: 1789637200,
      ...overrides,
    },
  });
}

/** Evolution v2 形态：event 小写点号、instance 是字符串 */
function v2Payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: "messages.upsert",
    instance: "inst-1",
    data: {
      key: {
        id: "wamid.V2",
        remoteJid: "8613900139000@s.whatsapp.net",
        fromMe: false,
      },
      pushName: "客户乙",
      message: { extendedTextMessage: { text: "在吗" } },
      messageTimestamp: 1789637200,
      ...overrides,
    },
    destination: "8613900139000",
    date_time: "2026-09-22T03:00:00.000Z",
  });
}

test("事件名归一：v1/v2 两种写法都认", () => {
  assert.equal(normalizeEvoEventName("MESSAGES_UPSERT"), "messages.upsert");
  assert.equal(normalizeEvoEventName("messages.upsert"), "messages.upsert");
  assert.equal(normalizeEvoEventName("Messages-Upsert"), "messages.upsert");
  assert.equal(normalizeEvoEventName("  MESSAGES_UPSERT  "), "messages.upsert");
  assert.equal(normalizeEvoEventName(undefined), "");
  assert.equal(normalizeEvoEventName(123), "");

  assert.equal(isMessageUpsertEvent("MESSAGES_UPSERT"), true);
  assert.equal(isMessageUpsertEvent("messages.upsert"), true);
  assert.equal(isMessageUpsertEvent("MESSAGES_UPDATE"), false);
  assert.equal(isMessageUpsertEvent("connection.update"), false);
  assert.equal(isMessageUpsertEvent(""), false);
});

test("号码归一：去掉 @ 后缀与 :设备位", () => {
  assert.equal(normalizeWhatsAppNumber("8613800138000@s.whatsapp.net"), "8613800138000");
  assert.equal(normalizeWhatsAppNumber("8613800138000:12@s.whatsapp.net"), "8613800138000");
  assert.equal(normalizeWhatsAppNumber("8613800138000"), "8613800138000");
  assert.equal(normalizeWhatsAppNumber(" 8613800138000@s.whatsapp.net "), "8613800138000");
});

test("时间戳归一：秒/毫秒/{low} 三种形态，异常返回 undefined", () => {
  assert.equal(extractTimestampSeconds(1789637200), 1789637200);
  assert.equal(extractTimestampSeconds(1789637200000), 1789637200);
  assert.equal(extractTimestampSeconds({ low: 1789637200, high: 0, unsigned: true }), 1789637200);
  assert.equal(extractTimestampSeconds(0), undefined);
  assert.equal(extractTimestampSeconds("1789637200"), undefined);
  assert.equal(extractTimestampSeconds(undefined), undefined);
});

test("messageType 缺失时按 message 键回退推断", () => {
  assert.equal(resolveMessageType({ messageType: "conversation" }, {}), "conversation");
  assert.equal(resolveMessageType({}, { conversation: "hi" }), "conversation");
  assert.equal(resolveMessageType({}, { extendedTextMessage: { text: "hi" } }), "extendedTextMessage");
  assert.equal(resolveMessageType({}, { imageMessage: { url: "x" } }), "imageMessage");
  assert.equal(resolveMessageType({}, {}), "");
});

test("v1 payload：解析出文本、发送者、wamid", () => {
  const result = parseEvoWebhook(v1Payload());
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.text, "你好");
  assert.equal(result.message.senderNumber, "8613800138000");
  assert.equal(result.message.wamid, "wamid.V1");
  assert.equal(result.message.senderName, "客户甲");
  assert.equal(result.message.timestampSeconds, 1789637200);
  assert.equal(result.message.remoteJid, "8613800138000@s.whatsapp.net");
});

test("v2 payload：小写点号事件名 + instance 为字符串，同样解析成功", () => {
  const result = parseEvoWebhook(v2Payload());
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.text, "在吗");
  assert.equal(result.message.senderNumber, "8613900139000");
  assert.equal(result.message.wamid, "wamid.V2");
});

test("文本回退：conversation 为空串时用 extendedTextMessage.text", () => {
  const result = parseEvoWebhook(
    v1Payload({ message: { conversation: "", extendedTextMessage: { text: "回退生效" } } }),
  );
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.text, "回退生效");
});

test("带设备位的 remoteJid 仍能得到正确回复号码", () => {
  const result = parseEvoWebhook(
    v1Payload({
      key: { id: "wamid.DEV", remoteJid: "8613800138000:12@s.whatsapp.net", fromMe: false },
    }),
  );
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.senderNumber, "8613800138000");
});

test("非消息事件一律跳过（回执 / 连接状态）", () => {
  for (const event of ["MESSAGES_UPDATE", "connection.update", "qrcode.updated"]) {
    const raw = JSON.stringify({ event, data: { key: { id: "x", remoteJid: "861@s.whatsapp.net" } } });
    const result = parseEvoWebhook(raw);
    assert.equal(result.kind, "skip");
    if (result.kind !== "skip") {
      return;
    }
    assert.equal(result.reason, "non_message_event");
  }
});

test("自己发的消息（fromMe）跳过", () => {
  const result = parseEvoWebhook(
    v1Payload({ key: { id: "wamid.ME", remoteJid: "8613800138000@s.whatsapp.net", fromMe: true } }),
  );
  assert.equal(result.kind, "skip");
  assert.equal(result.kind === "skip" ? result.reason : "", "from_me");
});

test("群消息与广播消息跳过", () => {
  const group = parseEvoWebhook(
    v1Payload({ key: { id: "wamid.G", remoteJid: "12345678@g.us", fromMe: false } }),
  );
  assert.equal(group.kind === "skip" ? group.reason : "", "group_message");

  const broadcast = parseEvoWebhook(
    v1Payload({ key: { id: "wamid.B", remoteJid: "status@broadcast", fromMe: false } }),
  );
  assert.equal(broadcast.kind === "skip" ? broadcast.reason : "", "broadcast_message");
});

test("图片消息解析为 media，带 caption / mimetype / fileLength（Long 形态）", () => {
  const result = parseEvoWebhook(
    v1Payload({
      message: {
        imageMessage: {
          url: "https://mmg.whatsapp.net/encrypted",
          mimetype: "image/jpeg",
          caption: "  帮我看下这张图  ",
          fileLength: { low: 78705, high: 0, unsigned: true },
        },
      },
      messageType: "imageMessage",
    }),
  );
  assert.equal(result.kind, "media");
  if (result.kind !== "media") {
    return;
  }
  assert.equal(result.message.mediaKind, "image");
  assert.equal(result.message.messageType, "imageMessage");
  assert.equal(result.message.caption, "帮我看下这张图");
  assert.equal(result.message.mimetype, "image/jpeg");
  // ⚠️ protobuf Long 必须被解成字节数，直接 Number() 会得到 NaN
  assert.equal(result.message.fileLengthBytes, 78705);
  assert.equal(result.message.senderNumber, "8613800138000");
  assert.equal(result.message.senderName, "客户甲");
  assert.equal(result.message.wamid, "wamid.V1");
});

test("documentWithCaptionMessage 解一层嵌套后能取到 caption 与 fileName", () => {
  const result = parseEvoWebhook(
    v1Payload({
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              fileName: "报价单.pdf",
              mimetype: "application/pdf",
              caption: "这是本月的报价",
              fileLength: 645874,
            },
          },
        },
      },
      messageType: "documentWithCaptionMessage",
    }),
  );
  assert.equal(result.kind, "media");
  if (result.kind !== "media") {
    return;
  }
  assert.equal(result.message.mediaKind, "document");
  assert.equal(result.message.caption, "这是本月的报价");
  assert.equal(result.message.fileName, "报价单.pdf");
  assert.equal(result.message.fileLengthBytes, 645874);
});

test("documentMessage 缺 fileName 时回退 title", () => {
  const result = parseEvoWebhook(
    v1Payload({
      message: { documentMessage: { title: "INVOICE.pdf", mimetype: "application/pdf" } },
      messageType: "documentMessage",
    }),
  );
  assert.equal(result.kind === "media" ? result.message.fileName : undefined, "INVOICE.pdf");
  assert.equal(result.kind === "media" ? result.message.caption : "x", "");
});

test("视频/语音走 unsupported_media（不静默，由上层回一句暂不支持）", () => {
  const video = parseEvoWebhook(
    v1Payload({ message: { videoMessage: { mimetype: "video/mp4" } }, messageType: "videoMessage" }),
  );
  assert.equal(video.kind, "unsupported_media");
  assert.equal(video.kind === "unsupported_media" ? video.message.messageType : "", "videoMessage");

  const audio = parseEvoWebhook(
    v1Payload({ message: { audioMessage: { ptt: true } }, messageType: "audioMessage" }),
  );
  assert.equal(audio.kind, "unsupported_media");
  assert.equal(audio.kind === "unsupported_media" ? audio.message.senderName : "", "客户甲");
});

test("贴纸 / 位置等仍然 skip（不是文件，不进 AI）", () => {
  for (const messageType of ["stickerMessage", "locationMessage", "contactMessage"]) {
    const result = parseEvoWebhook(
      v1Payload({ message: { [messageType]: {} }, messageType }),
    );
    assert.equal(result.kind, "skip", `${messageType} 应被跳过`);
    assert.equal(result.kind === "skip" ? result.reason : "", "unsupported_payload");
  }
});

test("内联 base64 走宽表查找（data / message / 媒体节点三处任一）", () => {
  const inline = "A".repeat(80);
  const onNode = parseEvoWebhook(
    v1Payload({
      message: { imageMessage: { base64: inline, mimetype: "image/png" } },
      messageType: "imageMessage",
    }),
  );
  assert.equal(onNode.kind === "media" ? onNode.message.inlineBase64 : undefined, inline);

  const onData = parseEvoWebhook(
    v1Payload({
      message: { imageMessage: { mimetype: "image/png" } },
      messageType: "imageMessage",
      base64: inline,
    }),
  );
  assert.equal(onData.kind === "media" ? onData.message.inlineBase64 : undefined, inline);

  // 过短的 base64 视为误命中（标志位之类），不能当文件
  const tooShort = parseEvoWebhook(
    v1Payload({
      message: { imageMessage: { base64: "abc", mimetype: "image/png" } },
      messageType: "imageMessage",
    }),
  );
  assert.equal(tooShort.kind === "media" ? tooShort.message.inlineBase64 : undefined, undefined);
});

test("parseFileLengthBytes 兼容数字 / Long / 字符串三种形态", () => {
  assert.equal(parseFileLengthBytes(78705), 78705);
  assert.equal(parseFileLengthBytes({ low: 78705, high: 0, unsigned: true }), 78705);
  assert.equal(parseFileLengthBytes("78705"), 78705);
  assert.equal(parseFileLengthBytes(undefined), undefined);
  assert.equal(parseFileLengthBytes({ unsigned: true }), undefined);
  assert.equal(parseFileLengthBytes("abc"), undefined);
});

test("异常输入不抛异常，只返回 skip", () => {
  assert.equal(parseEvoWebhook(undefined).kind, "skip");
  assert.equal(parseEvoWebhook(null).kind, "skip");
  assert.equal(parseEvoWebhook("").kind, "skip");
  assert.equal(parseEvoWebhook("   ").kind, "skip");
  assert.equal(parseEvoWebhook("not-json").kind, "skip");
  assert.equal(parseEvoWebhook("[1,2,3]").kind, "skip");
  assert.equal(parseEvoWebhook("{}").kind, "skip");

  const noKey = parseEvoWebhook(JSON.stringify({ event: "MESSAGES_UPSERT", data: {} }));
  assert.equal(noKey.kind === "skip" ? noKey.reason : "", "no_sender");

  const nonNumeric = parseEvoWebhook(
    v1Payload({ key: { id: "wamid.N", remoteJid: "abc@s.whatsapp.net", fromMe: false } }),
  );
  assert.equal(nonNumeric.kind === "skip" ? nonNumeric.reason : "", "no_sender");

  const emptyMessage = parseEvoWebhook(v1Payload({ message: {}, messageType: "" }));
  assert.equal(emptyMessage.kind === "skip" ? emptyMessage.reason : "", "unsupported_payload");
});

test("payload 为空 body 时跳过（controller 出错时可能推空）", () => {
  const result = parseEvoWebhook(Buffer.from("", "utf8"));
  assert.equal(result.kind === "skip" ? result.reason : "", "empty_body");
});

// ─────────────────────────────────────────────────────────────
// BSUID：WhatsApp 对部分用户只下发 `<国家码>.<数字>` 的业务范围用户 ID。
// 2026-12-04 线上：这类消息被 "必须是纯数字" 的闸门判成 no_sender 静默丢弃，
// 表现为"WABA 配好了却不回复"。
// ─────────────────────────────────────────────────────────────
test("BSUID 发送方：正常入库并标记 senderKind=bsuid", () => {
  const raw = JSON.stringify({
    event: "MESSAGES_UPSERT",
    instance: { instanceId: "inst-1", instanceName: "inst-1" },
    data: {
      key: { id: "wamid.BSUID", remoteJid: "MY.1927652005264158@s.whatsapp.net", fromMe: false },
      pushName: "客户乙",
      message: { conversation: "在吗" },
      messageType: "conversation",
      messageTimestamp: 1789637200,
    },
  });

  const result = parseEvoWebhook(raw);
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.senderNumber, "MY.1927652005264158");
  assert.equal(result.message.senderKind, "bsuid");
  assert.equal(result.message.text, "在吗");
});

test("普通手机号：senderKind 仍为 phone", () => {
  const result = parseEvoWebhook(v1Payload());
  assert.equal(result.kind, "text");
  if (result.kind !== "text") {
    return;
  }
  assert.equal(result.message.senderKind, "phone");
});

test("无法识别的发送方（既非号码也非 BSUID）依旧丢弃", () => {
  const raw = JSON.stringify({
    event: "MESSAGES_UPSERT",
    instance: { instanceId: "inst-1" },
    data: {
      key: { id: "wamid.X", remoteJid: "not-a-user@s.whatsapp.net", fromMe: false },
      message: { conversation: "hi" },
      messageType: "conversation",
    },
  });
  const result = parseEvoWebhook(raw);
  assert.equal(result.kind, "skip");
  if (result.kind !== "skip") {
    return;
  }
  assert.equal(result.reason, "no_sender");
});
