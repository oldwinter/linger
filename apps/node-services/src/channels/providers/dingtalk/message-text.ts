import type { DingTalkMessage } from "./protocol.js";

function text(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number"
      ? String(value)
      : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function dingTalkMessageText(message: DingTalkMessage): string {
  const direct = message.text ?? message.content;
  if (typeof direct === "string") {
    try {
      const parsed: unknown = JSON.parse(direct);
      return text(record(parsed).content ?? record(parsed).text) || direct;
    } catch {
      return direct;
    }
  }
  if (direct && typeof direct === "object")
    return text(record(direct).content ?? record(direct).text);
  return text(message.msg ?? message.message);
}
