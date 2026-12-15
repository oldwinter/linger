import { isRecord } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type { CardCallbackDeferralProbe } from "../../adapter.js";
import {
  telegramCardDecisionTag,
  type ParsedTelegramCallback,
} from "./formatting.js";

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

export function persistedCardRefStepKey(
  ref: PersistedCardRef | undefined,
): string | undefined {
  if (!ref || ref.version === undefined) return undefined;
  const step =
    ref.kind === "question"
      ? ref.stepIndex !== undefined
        ? String(ref.stepIndex)
        : undefined
      : ref.kind === "approval"
        ? "ap"
        : undefined;
  if (step === undefined) return undefined;
  return `${ref.decisionId}:${String(ref.version)}:${step}`;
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
  if (!ref || ref.messageId === undefined) {
    return undefined;
  }
  const stepKey = persistedCardRefStepKey(ref);
  if (!stepKey) return undefined;
  return { stepKey, ref };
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

export interface PendingReplayCardHint {
  readonly tag: string;
  readonly decisionId: string;
  readonly kind: "approval" | "question";
  readonly version: number;
  readonly stepIndex?: number;
  readonly allowEarlierQuestionStep?: boolean;
  readonly messageId?: number;
}

export function buildCallbackDeferralProbe(
  parsed: ParsedTelegramCallback,
  messageId: number | undefined,
): CardCallbackDeferralProbe {
  return {
    tag: parsed.tag,
    kind: parsed.kind === "approval" ? "approval" : "question",
    version: parsed.version,
    ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
  };
}

export function matchesPersistedCardRefProbe(
  ref: PersistedCardRef | undefined,
  probe: CardCallbackDeferralProbe,
): boolean {
  if (!ref || ref.tag !== probe.tag) return false;
  if (ref.kind !== undefined && ref.kind !== probe.kind) return false;
  if (ref.version !== undefined && ref.version !== probe.version) return false;
  if (
    probe.kind === "question" &&
    ref.stepIndex !== undefined &&
    probe.stepIndex !== undefined &&
    ref.stepIndex !== probe.stepIndex
  ) {
    return false;
  }
  if (
    ref.messageId !== undefined &&
    probe.messageId !== undefined &&
    ref.messageId !== probe.messageId
  ) {
    return false;
  }
  return true;
}

export function isSamePendingCardTarget(
  a: PendingCardState | undefined,
  b: PendingCardState,
): boolean {
  if (!a) return false;
  return (
    a.decisionId === b.decisionId &&
    a.kind === b.kind &&
    a.version === b.version &&
    (b.kind !== "question" ||
      (a.kind === "question" && a.currentIndex === b.currentIndex))
  );
}

export function matchesPersistedCardState(
  ref: PersistedCardRef | undefined,
  card: PendingCardState,
  requireExactStep = false,
): boolean {
  if (!ref || ref.decisionId !== card.decisionId) return false;
  if (ref.kind !== undefined && ref.kind !== card.kind) return false;
  if (ref.version !== undefined && ref.version !== card.version) return false;
  if (card.kind === "question") {
    return requireExactStep
      ? ref.stepIndex === card.currentIndex
      : ref.stepIndex === undefined || ref.stepIndex === card.currentIndex;
  }
  return true;
}

export function matchesHandledCardRef(
  ref: PersistedCardRef | undefined,
  decisionId: string,
  parsed: ParsedTelegramCallback,
  cbqMessageId: number | undefined,
): boolean {
  if (
    !ref ||
    ref.tag !== parsed.tag ||
    ref.decisionId !== decisionId ||
    ref.messageId !== cbqMessageId ||
    ref.version !== parsed.version
  ) {
    return false;
  }
  return parsed.kind === "approval"
    ? ref.kind === "approval"
    : ref.kind === "question" && ref.stepIndex === parsed.stepIndex;
}

export interface TrackedCardCallbackView {
  readonly state: PendingCardState;
  readonly messageId: number | undefined;
}

export function resolveActiveCallbackCardMatch(
  tracked: TrackedCardCallbackView | undefined,
  ref: PersistedCardRef | undefined,
  parsed: ParsedTelegramCallback,
  cbqMessageId: number | undefined,
):
  | {
      readonly decisionId: string;
      readonly messageId: number;
      readonly matched: true;
    }
  | { readonly matched: false } {
  const decisionId = tracked?.state.decisionId ?? ref?.decisionId;
  const expectedMessageId = tracked?.messageId ?? ref?.messageId;
  const activeKind = tracked?.state.kind ?? ref?.kind;
  const activeVersion = tracked?.state.version ?? ref?.version;
  const activeStepIndex =
    tracked?.state.kind === "question"
      ? tracked.state.currentIndex
      : ref?.stepIndex;
  const messageMatches =
    expectedMessageId !== undefined &&
    cbqMessageId !== undefined &&
    cbqMessageId === expectedMessageId;
  const targetMatches =
    parsed.kind === "approval"
      ? activeKind === "approval" &&
        activeVersion !== undefined &&
        activeVersion === parsed.version
      : activeKind === "question" &&
        activeVersion !== undefined &&
        activeVersion === parsed.version &&
        activeStepIndex !== undefined &&
        activeStepIndex === parsed.stepIndex;
  if (!decisionId || !messageMatches || !targetMatches) {
    return { matched: false };
  }
  return { matched: true, decisionId, messageId: cbqMessageId };
}

export function matchesHandledTrackedCard(
  tracked: TrackedCardCallbackView | undefined,
  decisionId: string,
  parsed: ParsedTelegramCallback,
  cbqMessageId: number | undefined,
): boolean {
  if (
    !tracked ||
    tracked.state.decisionId !== decisionId ||
    tracked.messageId !== cbqMessageId ||
    tracked.state.version !== parsed.version
  ) {
    return false;
  }
  return parsed.kind === "approval"
    ? tracked.state.kind === "approval"
    : tracked.state.kind === "question" &&
        tracked.state.currentIndex === parsed.stepIndex;
}

export function resolveCallbackSubmissionPayload(
  parsed: Exclude<ParsedTelegramCallback, { readonly kind: "checkbox_toggle" }>,
  decisionId: string,
  trackedSelections: ReadonlySet<number> | undefined,
  refSelections: readonly number[] | undefined,
):
  | { readonly ok: true; readonly answerText: string; readonly casKey: string }
  | { readonly ok: false; readonly emptySelectionNotice: string } {
  if (parsed.kind === "approval") {
    return {
      ok: true,
      answerText: parsed.approve ? "1" : "2",
      casKey: `ap:${decisionId}:${String(parsed.version)}`,
    };
  }
  if (parsed.kind === "radio") {
    return {
      ok: true,
      answerText: String(parsed.optionIndex + 1),
      casKey: `q:${decisionId}:${String(parsed.version)}:${String(parsed.stepIndex)}`,
    };
  }
  const selected = trackedSelections
    ? [...trackedSelections].sort((a, b) => a - b)
    : refSelections
      ? [...refSelections].sort((a, b) => a - b)
      : [];
  if (selected.length === 0) {
    return {
      ok: false,
      emptySelectionNotice: "Select at least one option first.",
    };
  }
  return {
    ok: true,
    answerText: selected.map((idx) => String(idx + 1)).join(","),
    casKey: `q:${decisionId}:${String(parsed.version)}:${String(parsed.stepIndex)}`,
  };
}

/**
 * Extracts cold-start replay card hints from persisted `outbound_progress`,
 * `pending_question_delivery`, and `pending_card_transition` entries so a
 * standalone Telegram adapter never discards or strips buttons for a card
 * awaiting replay hydration.
 */
export function parseColdStartReplayCardHints(
  initialState: Record<string, unknown> | undefined,
): readonly PendingReplayCardHint[] {
  if (!initialState) return [];
  const hints: PendingReplayCardHint[] = [];
  const rawProgress = initialState.outbound_progress;
  if (
    isRecord(rawProgress) &&
    rawProgress.cardSent === true &&
    rawProgress.cardPersisted !== true
  ) {
    const progressRef = parseOutboundProgressCardRef(rawProgress)?.ref;
    if (progressRef?.kind && progressRef.version !== undefined) {
      hints.push({
        tag: progressRef.tag,
        decisionId: progressRef.decisionId,
        kind: progressRef.kind,
        version: progressRef.version,
        ...(progressRef.stepIndex !== undefined
          ? { stepIndex: progressRef.stepIndex }
          : {}),
        ...(progressRef.messageId !== undefined
          ? { messageId: progressRef.messageId }
          : {}),
      });
    }
  }
  const rawWal = initialState.pending_question_delivery;
  if (isRecord(rawWal)) {
    const decisionId =
      typeof rawWal.decisionId === "string" ? rawWal.decisionId.trim() : "";
    const version =
      typeof rawWal.version === "number" &&
      Number.isInteger(rawWal.version) &&
      rawWal.version >= 1
        ? rawWal.version
        : undefined;
    const rawStep =
      typeof rawWal.stepIndex === "number"
        ? rawWal.stepIndex
        : typeof rawWal.questionIndex === "number"
          ? rawWal.questionIndex
          : undefined;
    const stepIndex =
      rawStep !== undefined && Number.isInteger(rawStep) && rawStep >= 0
        ? rawStep
        : undefined;
    const receipt = parseQuestionDeliveryReceiptRef(rawWal)?.ref;
    if (decisionId && version !== undefined && stepIndex !== undefined) {
      hints.push({
        tag: receipt?.tag ?? telegramCardDecisionTag(decisionId),
        decisionId,
        kind: "question",
        version,
        stepIndex,
        allowEarlierQuestionStep: true,
        ...(receipt?.messageId !== undefined
          ? { messageId: receipt.messageId }
          : {}),
      });
    }
  }
  const rawTransition = initialState.pending_card_transition;
  if (isRecord(rawTransition)) {
    const decisionId =
      typeof rawTransition.decisionId === "string"
        ? rawTransition.decisionId.trim()
        : "";
    const version =
      typeof rawTransition.version === "number" &&
      Number.isInteger(rawTransition.version) &&
      rawTransition.version >= 1
        ? rawTransition.version
        : undefined;
    const kind =
      rawTransition.cardKind === "approval" ||
      rawTransition.cardKind === "question"
        ? rawTransition.cardKind
        : undefined;
    const stepIndex =
      typeof rawTransition.stepIndex === "number" &&
      Number.isInteger(rawTransition.stepIndex) &&
      rawTransition.stepIndex >= 0
        ? rawTransition.stepIndex
        : undefined;
    if (decisionId && version !== undefined && kind) {
      hints.push({
        tag: telegramCardDecisionTag(decisionId),
        decisionId,
        kind,
        version,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
      });
    }
  }
  return hints;
}

export function matchesPendingReplayCardHint(
  hint: PendingReplayCardHint,
  probe: CardCallbackDeferralProbe,
): boolean {
  if (
    hint.tag !== probe.tag ||
    hint.kind !== probe.kind ||
    hint.version !== probe.version
  ) {
    return false;
  }
  if (
    probe.kind === "question" &&
    hint.stepIndex !== undefined &&
    probe.stepIndex !== undefined
  ) {
    if (hint.allowEarlierQuestionStep) {
      if (probe.stepIndex > hint.stepIndex) return false;
      if (
        probe.stepIndex === hint.stepIndex &&
        hint.messageId !== undefined &&
        probe.messageId !== undefined &&
        hint.messageId !== probe.messageId
      ) {
        return false;
      }
      return true;
    }
    if (probe.stepIndex !== hint.stepIndex) return false;
  }
  if (
    hint.messageId !== undefined &&
    probe.messageId !== undefined &&
    hint.messageId !== probe.messageId
  ) {
    return false;
  }
  return true;
}
