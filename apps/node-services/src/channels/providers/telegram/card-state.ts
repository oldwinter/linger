import { isRecord } from "@linger/service-kit";

import { telegramCardDecisionTag } from "./formatting.js";

export interface PersistedCardRef {
  readonly tag: string;
  readonly decisionId: string;
  readonly kind?: "approval" | "question";
  readonly version?: number;
  readonly stepIndex?: number;
  readonly messageId?: number;
  readonly selectedCheckboxes?: readonly number[];
}

export function parsePersistedCardRef(
  raw: unknown,
): PersistedCardRef | undefined {
  if (!isRecord(raw)) return undefined;
  const tag = typeof raw.tag === "string" ? raw.tag.trim() : "";
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  if (!tag || !decisionId) return undefined;
  const kind =
    raw.kind === "approval" || raw.kind === "question" ? raw.kind : undefined;
  const version =
    typeof raw.version === "number" &&
    Number.isInteger(raw.version) &&
    raw.version >= 1
      ? raw.version
      : undefined;
  const stepIndex =
    typeof raw.stepIndex === "number" &&
    Number.isInteger(raw.stepIndex) &&
    raw.stepIndex >= 0
      ? raw.stepIndex
      : undefined;
  const messageId =
    typeof raw.messageId === "number" && Number.isSafeInteger(raw.messageId)
      ? raw.messageId
      : undefined;
  const selectedCheckboxes = Array.isArray(raw.selectedCheckboxes)
    ? raw.selectedCheckboxes.filter(
        (idx): idx is number =>
          typeof idx === "number" && Number.isInteger(idx) && idx >= 0,
      )
    : undefined;
  return {
    tag,
    decisionId,
    ...(kind ? { kind } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(selectedCheckboxes && selectedCheckboxes.length > 0
      ? { selectedCheckboxes }
      : {}),
  };
}

/**
 * Extracts a sent-card ref from a persisted `outbound_progress.cardStatePatch`
 * so a cold-start replay that backfills `pending_card` without resending the
 * card still resolves its Telegram `messageId` when `syncPendingCard` activates it.
 */
export function parseOutboundProgressCardRef(
  raw: unknown,
): { readonly stepKey: string; readonly ref: PersistedCardRef } | undefined {
  if (!isRecord(raw) || raw.cardSent !== true) return undefined;
  const cardStatePatch = isRecord(raw.cardStatePatch)
    ? raw.cardStatePatch
    : undefined;
  const ref = parsePersistedCardRef(cardStatePatch?.active_card_ref);
  if (!ref || ref.messageId === undefined || ref.version === undefined) {
    return undefined;
  }
  const step =
    ref.kind === "question"
      ? ref.stepIndex !== undefined
        ? String(ref.stepIndex)
        : undefined
      : ref.kind === "approval"
        ? "ap"
        : undefined;
  if (step === undefined) return undefined;
  return {
    stepKey: `${ref.decisionId}:${String(ref.version)}:${step}`,
    ref,
  };
}

/**
 * Extracts a sent-card ref from a persisted `pending_question_delivery` receipt
 * so a restart after sending Q2 (before `pending_card` persisted) still resolves
 * Q2's Telegram `messageId` when `syncPendingCard(nextState)` activates Q2.
 */
export function parseQuestionDeliveryReceiptRef(
  raw: unknown,
): { readonly stepKey: string; readonly ref: PersistedCardRef } | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.phase === "dispatching_question" && raw.cardSent !== true) {
    return undefined;
  }
  const sendPatch = isRecord(raw.sendPatch) ? raw.sendPatch : undefined;
  const receiptRef = isRecord(sendPatch?.active_card_ref)
    ? sendPatch.active_card_ref
    : undefined;
  const decisionId =
    typeof receiptRef?.decisionId === "string" && receiptRef.decisionId.trim()
      ? receiptRef.decisionId.trim()
      : typeof raw.decisionId === "string"
        ? raw.decisionId.trim()
        : "";
  const version =
    typeof receiptRef?.version === "number" &&
    Number.isInteger(receiptRef.version) &&
    receiptRef.version >= 1
      ? receiptRef.version
      : typeof raw.version === "number" &&
          Number.isInteger(raw.version) &&
          raw.version >= 1
        ? raw.version
        : undefined;
  const stepIndex =
    typeof receiptRef?.stepIndex === "number" &&
    Number.isInteger(receiptRef.stepIndex) &&
    receiptRef.stepIndex >= 0
      ? receiptRef.stepIndex
      : typeof raw.stepIndex === "number" &&
          Number.isInteger(raw.stepIndex) &&
          raw.stepIndex >= 0
        ? raw.stepIndex
        : undefined;
  const messageId =
    typeof receiptRef?.messageId === "number" &&
    Number.isSafeInteger(receiptRef.messageId)
      ? receiptRef.messageId
      : typeof raw.sentMessageId === "number" &&
          Number.isSafeInteger(raw.sentMessageId)
        ? raw.sentMessageId
        : undefined;
  if (
    !decisionId ||
    version === undefined ||
    stepIndex === undefined ||
    messageId === undefined
  ) {
    return undefined;
  }
  const tag =
    typeof receiptRef?.tag === "string" && receiptRef.tag.trim()
      ? receiptRef.tag.trim()
      : telegramCardDecisionTag(decisionId);
  return {
    stepKey: `${decisionId}:${String(version)}:${String(stepIndex)}`,
    ref: {
      tag,
      decisionId,
      kind: "question",
      version,
      stepIndex,
      messageId,
      selectedCheckboxes: [],
    },
  };
}
