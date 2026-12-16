import { createHash } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type { CardCallbackDeferralProbe } from "./adapter.js";

export type ChannelMessageId = string | number;

export type ParsedInteractiveCardAction =
  | {
      readonly kind: "approval";
      readonly tag: string;
      readonly version: number;
      readonly approve: boolean;
    }
  | {
      readonly kind: "radio";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
      readonly optionIndex: number;
    }
  | {
      readonly kind: "checkbox_toggle";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
      readonly optionIndex: number;
      readonly selectionRevision?: number;
    }
  | {
      readonly kind: "checkbox_submit";
      readonly tag: string;
      readonly version: number;
      readonly stepIndex: number;
      readonly selectionRevision?: number;
    };

export interface ChannelPersistedCardRef<
  TId extends ChannelMessageId = ChannelMessageId,
> {
  readonly tag: string;
  readonly decisionId: string;
  readonly kind?: "approval" | "question";
  readonly version?: number;
  readonly stepIndex?: number;
  readonly messageId?: TId;
  readonly selectedCheckboxes?: readonly number[];
  readonly selectionRevision?: number;
  readonly uiSyncPending?: boolean;
}

export interface ChannelPendingReplayCardHint<
  TId extends ChannelMessageId = ChannelMessageId,
> {
  readonly tag: string;
  readonly decisionId: string;
  readonly kind: "approval" | "question";
  readonly version: number;
  readonly stepIndex?: number;
  readonly allowEarlierQuestionStep?: boolean;
  readonly messageId?: TId;
}

export interface TrackedCardCallbackView<
  TId extends ChannelMessageId = ChannelMessageId,
> {
  readonly state: PendingCardState;
  readonly messageId: TId | undefined;
}

/** Produces a deterministic 16-hex-char tag for a decisionId to fit provider button payload limits. */
export function channelCardDecisionTag(decisionId: string): string {
  return createHash("sha256").update(decisionId).digest("hex").slice(0, 16);
}

/** Parses and validates compact interactive button payloads (`ap:*`, `qr:*`, `qt:*`, `qs:*`). */
export function parseInteractiveCardPayload(
  raw: string | undefined,
  maxBytes: number,
): ParsedInteractiveCardAction | undefined {
  if (!raw || Buffer.byteLength(raw, "utf8") > maxBytes) return undefined;
  const parts = raw.split(":");
  const kind = parts[0];
  const tag = parts[1];
  if (!tag || !/^[a-f0-9]{16}$/.test(tag)) return undefined;

  if (kind === "ap" && parts.length === 4) {
    const version = Number(parts[2]);
    if (!Number.isInteger(version) || version < 1) return undefined;
    if (parts[3] !== "1" && parts[3] !== "0") return undefined;
    return { kind: "approval", tag, version, approve: parts[3] === "1" };
  }

  if (kind === "qr" && parts.length === 5) {
    const version = Number(parts[2]);
    const stepIndex = Number(parts[3]);
    const optionIndex = Number(parts[4]);
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0
    ) {
      return undefined;
    }
    return {
      kind: "radio",
      tag,
      version,
      stepIndex,
      optionIndex,
    };
  }

  if (kind === "qt" && (parts.length === 5 || parts.length === 6)) {
    const version = Number(parts[2]);
    const stepIndex = Number(parts[3]);
    const optionIndex = Number(parts[4]);
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0
    ) {
      return undefined;
    }
    let selectionRevision: number | undefined;
    if (parts.length === 6) {
      const rawRev = parts[5] ?? "";
      if (!/^\d+$/.test(rawRev)) return undefined;
      const parsedRev = Number(rawRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) return undefined;
      selectionRevision = parsedRev;
    }
    return {
      kind: "checkbox_toggle",
      tag,
      version,
      stepIndex,
      optionIndex,
      ...(selectionRevision !== undefined ? { selectionRevision } : {}),
    };
  }

  if (kind === "qs" && (parts.length === 4 || parts.length === 5)) {
    const version = Number(parts[2]);
    const stepIndex = Number(parts[3]);
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0
    ) {
      return undefined;
    }
    let selectionRevision: number | undefined;
    if (parts.length === 5) {
      const rawRev = parts[4] ?? "";
      if (!/^\d+$/.test(rawRev)) return undefined;
      const parsedRev = Number(rawRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) return undefined;
      selectionRevision = parsedRev;
    }
    return {
      kind: "checkbox_submit",
      tag,
      version,
      stepIndex,
      ...(selectionRevision !== undefined ? { selectionRevision } : {}),
    };
  }

  return undefined;
}

export function sameChannelMessageId(
  a: ChannelMessageId | undefined,
  b: ChannelMessageId | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return String(a) === String(b);
}

export function parseAnyMessageId(raw: unknown): ChannelMessageId | undefined {
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function parseNumericMessageId(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : undefined;
}

export function parseStringMessageId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

/** Returns a validated persisted `active_card_ref` object from `adapterState`, if present. */
export function extractPersistedActiveCardRef(
  adapterState: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return parseChannelPersistedCardRef(
    adapterState?.active_card_ref,
    parseAnyMessageId,
  ) !== undefined
    ? (adapterState?.active_card_ref as Record<string, unknown>)
    : undefined;
}

export function parseChannelPersistedCardRef<TId extends ChannelMessageId>(
  raw: unknown,
  parseId: (v: unknown) => TId | undefined,
): ChannelPersistedCardRef<TId> | undefined {
  if (!isRecord(raw)) return undefined;
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  if (!decisionId) return undefined;
  const explicitTag = typeof raw.tag === "string" ? raw.tag.trim() : "";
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
  const messageId = parseId(raw.messageId);
  if (
    !explicitTag &&
    kind === undefined &&
    version === undefined &&
    messageId === undefined
  ) {
    return undefined;
  }
  const tag = explicitTag || channelCardDecisionTag(decisionId);
  const selectedCheckboxes = Array.isArray(raw.selectedCheckboxes)
    ? raw.selectedCheckboxes.filter(
        (idx): idx is number =>
          typeof idx === "number" && Number.isInteger(idx) && idx >= 0,
      )
    : undefined;
  const selectionRevision =
    typeof raw.selectionRevision === "number" &&
    Number.isSafeInteger(raw.selectionRevision) &&
    raw.selectionRevision >= 0
      ? raw.selectionRevision
      : undefined;
  const uiSyncPending = raw.uiSyncPending === true;
  return {
    tag,
    decisionId,
    ...(kind ? { kind } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(selectedCheckboxes !== undefined ? { selectedCheckboxes } : {}),
    ...(selectionRevision !== undefined ? { selectionRevision } : {}),
    ...(uiSyncPending ? { uiSyncPending: true } : {}),
  };
}

export function channelCardRefStepKey<TId extends ChannelMessageId>(
  ref: ChannelPersistedCardRef<TId> | undefined,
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

export function parseChannelOutboundProgressCardRef<
  TId extends ChannelMessageId,
>(
  raw: unknown,
  parseId: (v: unknown) => TId | undefined,
):
  | { readonly stepKey: string; readonly ref: ChannelPersistedCardRef<TId> }
  | undefined {
  if (!isRecord(raw) || raw.cardSent !== true) return undefined;
  const cardStatePatch = isRecord(raw.cardStatePatch)
    ? raw.cardStatePatch
    : undefined;
  const ref = parseChannelPersistedCardRef(
    cardStatePatch?.active_card_ref,
    parseId,
  );
  if (!ref || ref.messageId === undefined) return undefined;
  const stepKey = channelCardRefStepKey(ref);
  if (!stepKey) return undefined;
  return { stepKey, ref };
}

export function parseChannelQuestionDeliveryReceiptRef<
  TId extends ChannelMessageId,
>(
  raw: unknown,
  parseId: (v: unknown) => TId | undefined,
):
  | { readonly stepKey: string; readonly ref: ChannelPersistedCardRef<TId> }
  | undefined {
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
    parseId(receiptRef?.messageId) ?? parseId(raw.sentMessageId);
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
      : channelCardDecisionTag(decisionId);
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

export function buildChannelCallbackDeferralProbe(
  parsed: ParsedInteractiveCardAction,
  messageId: ChannelMessageId | undefined,
): CardCallbackDeferralProbe {
  return {
    tag: parsed.tag,
    kind: parsed.kind === "approval" ? "approval" : "question",
    version: parsed.version,
    ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
  };
}

export function matchesChannelPersistedCardRefProbe<
  TId extends ChannelMessageId,
>(
  ref: ChannelPersistedCardRef<TId> | undefined,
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
    !sameChannelMessageId(ref.messageId, probe.messageId)
  ) {
    return false;
  }
  return true;
}

export function isSameChannelPendingCardTarget(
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

export function matchesChannelPersistedCardState<TId extends ChannelMessageId>(
  ref: ChannelPersistedCardRef<TId> | undefined,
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

export function matchesChannelHandledCardRef<TId extends ChannelMessageId>(
  ref: ChannelPersistedCardRef<TId> | undefined,
  decisionId: string,
  parsed: ParsedInteractiveCardAction,
  cbqMessageId: TId | undefined,
): boolean {
  if (
    !ref ||
    ref.tag !== parsed.tag ||
    ref.decisionId !== decisionId ||
    !sameChannelMessageId(ref.messageId, cbqMessageId) ||
    ref.version !== parsed.version
  ) {
    return false;
  }
  return parsed.kind === "approval"
    ? ref.kind === "approval"
    : ref.kind === "question" && ref.stepIndex === parsed.stepIndex;
}

export function resolveChannelActiveCallbackCardMatch<
  TId extends ChannelMessageId,
>(
  tracked: TrackedCardCallbackView<TId> | undefined,
  ref: ChannelPersistedCardRef<TId> | undefined,
  parsed: ParsedInteractiveCardAction,
  cbqMessageId: TId | undefined,
):
  | {
      readonly decisionId: string;
      readonly messageId: TId;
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
    cbqMessageId !== undefined &&
    sameChannelMessageId(expectedMessageId, cbqMessageId);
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

export function matchesChannelHandledTrackedCard<TId extends ChannelMessageId>(
  tracked: TrackedCardCallbackView<TId> | undefined,
  decisionId: string,
  parsed: ParsedInteractiveCardAction,
  cbqMessageId: TId | undefined,
): boolean {
  if (
    !tracked ||
    tracked.state.decisionId !== decisionId ||
    !sameChannelMessageId(tracked.messageId, cbqMessageId) ||
    tracked.state.version !== parsed.version
  ) {
    return false;
  }
  return parsed.kind === "approval"
    ? tracked.state.kind === "approval"
    : tracked.state.kind === "question" &&
        tracked.state.currentIndex === parsed.stepIndex;
}

export function resolveChannelCallbackSubmissionPayload(
  parsed: Exclude<
    ParsedInteractiveCardAction,
    { readonly kind: "checkbox_toggle" }
  >,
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

export function parseChannelColdStartReplayCardHints<
  TId extends ChannelMessageId,
>(
  initialState: Record<string, unknown> | undefined,
  parseId: (v: unknown) => TId | undefined,
): readonly ChannelPendingReplayCardHint<TId>[] {
  if (!initialState) return [];
  const hints: ChannelPendingReplayCardHint<TId>[] = [];
  const rawProgress = initialState.outbound_progress;
  if (
    isRecord(rawProgress) &&
    rawProgress.cardSent === true &&
    rawProgress.cardPersisted !== true
  ) {
    const progressRef = parseChannelOutboundProgressCardRef(
      rawProgress,
      parseId,
    )?.ref;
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
    const receipt = parseChannelQuestionDeliveryReceiptRef(
      rawWal,
      parseId,
    )?.ref;
    if (decisionId && version !== undefined && stepIndex !== undefined) {
      hints.push({
        tag: receipt?.tag ?? channelCardDecisionTag(decisionId),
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
        tag: channelCardDecisionTag(decisionId),
        decisionId,
        kind,
        version,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
      });
    }
  }
  return hints;
}

export function matchesChannelPendingReplayCardHint<
  TId extends ChannelMessageId,
>(
  hint: ChannelPendingReplayCardHint<TId>,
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
        !sameChannelMessageId(hint.messageId, probe.messageId)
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
    !sameChannelMessageId(hint.messageId, probe.messageId)
  ) {
    return false;
  }
  return true;
}
