/**
 * 出站消息 id 的兜底规则（无外部依赖，便于单测）。
 *
 * ⚠️ 为什么必须有：2026-12-02 实测，媒体分支返回空 `messageId` 后，核心判定
 * `adapter_returned_no_identity` 并把整轮回复 **suppressed** —— 客户什么都收不到，
 * 而日志里写的是"发送成功"。文字路径一直正常，所以这个坑只有发图时才暴露。
 */
import { randomUUID } from "node:crypto";

/**
 * EVO 回了 id 就用它；没回就合成一个非空值（语义：这条消息已交付给 EVO）。
 * 合成值只用于满足核心的交付契约，真实 wamid 以实例日志 `outbound media sent … wamid=` 为准。
 */
export function resolveMediaMessageId(reported: string): string {
  const trimmed = reported.trim();
  if (trimmed !== "") {
    return trimmed;
  }
  return `evo-media-${randomUUID()}`;
}
