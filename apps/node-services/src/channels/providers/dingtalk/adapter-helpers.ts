import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type {
  DingTalkPersistedCardRef,
  ParsedDingTalkCardAction,
} from "./cards.js";
import { dingTalkCardDecisionTag } from "./cards.js";

export function callbackConversationType(
  messageConversationType: string | undefined,
  messageDataConversationType: string | undefined,
  frameDataConversationType: string | undefined,
): boolean {
  const values = [
    messageConversationType,
    messageDataConversationType,
    frameDataConversationType,
  ].filter(Boolean);
  return values.length > 0 && values.every((value) => value === "1");
}

export function cardCallbackInstanceId(
  message: Record<string, unknown>,
  messageData: unknown,
  frameData: unknown,
  text: (value: unknown) => string,
): string | undefined {
  const instanceId = text(
    message.cardInstanceId ??
      message.instanceId ??
      nested(messageData, "cardInstanceId") ??
      nested(messageData, "instanceId") ??
      nested(messageData, "messageId") ??
      nested(frameData, "cardInstanceId") ??
      nested(frameData, "instanceId") ??
      nested(frameData, "messageId"),
  );
  return instanceId || undefined;
}

function nested(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  return (value as Record<string, unknown>)[key];
}

export function matchesDingTalkCardIdentity(
  parsed: ParsedDingTalkCardAction,
  ref: DingTalkPersistedCardRef | undefined,
  pending: PendingCardState,
  callbackMessageId: string | undefined,
  text: (value: unknown) => string,
): boolean {
  if (!ref) return false;
  const expectedTag = dingTalkCardDecisionTag(pending.decisionId);
  const expectedStep =
    pending.kind === "question" ? pending.currentIndex : undefined;
  if (
    parsed.tag !== expectedTag ||
    ref.tag !== expectedTag ||
    ref.decisionId !== pending.decisionId ||
    ref.kind !== pending.kind ||
    ref.version !== pending.version ||
    parsed.version !== pending.version ||
    parsed.version !== ref.version ||
    (pending.kind === "question" &&
      (parsed.kind === "approval" ||
        parsed.stepIndex !== expectedStep ||
        ref.stepIndex !== expectedStep)) ||
    (pending.kind === "approval" && parsed.kind !== "approval")
  )
    return false;
  if (parsed.kind === "radio" || parsed.kind === "checkbox_toggle") {
    const question =
      pending.kind === "question"
        ? pending.questions[pending.currentIndex]
        : undefined;
    if (
      !question ||
      parsed.optionIndex < 0 ||
      parsed.optionIndex >= question.options.length
    )
      return false;
  }
  return (
    callbackMessageId !== undefined && text(ref.messageId) === callbackMessageId
  );
}

export async function withDingTalkCardLock(
  locks: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  locks.set(key, current);
  try {
    await current;
  } finally {
    if (locks.get(key) === current) locks.delete(key);
  }
}
