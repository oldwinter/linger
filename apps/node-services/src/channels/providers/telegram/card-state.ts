import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type { CardCallbackDeferralProbe } from "../../adapter.js";
import {
  buildChannelCallbackDeferralProbe,
  channelCardRefStepKey,
  isSameChannelPendingCardTarget,
  matchesChannelHandledCardRef,
  matchesChannelHandledTrackedCard,
  matchesChannelPendingReplayCardHint,
  matchesChannelPersistedCardRefProbe,
  matchesChannelPersistedCardState,
  parseChannelColdStartReplayCardHints,
  parseChannelOutboundProgressCardRef,
  parseChannelPersistedCardRef,
  parseChannelQuestionDeliveryReceiptRef,
  parseNumericMessageId,
  resolveChannelActiveCallbackCardMatch,
  resolveChannelCallbackSubmissionPayload,
  type ChannelPendingReplayCardHint,
  type ChannelPersistedCardRef,
  type TrackedCardCallbackView as GenericTrackedCardCallbackView,
} from "../../card-ref.js";
import type { ParsedTelegramCallback } from "./formatting.js";

export type PersistedCardRef = ChannelPersistedCardRef<number>;
export type PendingReplayCardHint = ChannelPendingReplayCardHint<number>;
export type TrackedCardCallbackView = GenericTrackedCardCallbackView<number>;

export function parsePersistedCardRef(
  raw: unknown,
): PersistedCardRef | undefined {
  return parseChannelPersistedCardRef(raw, parseNumericMessageId);
}

export function persistedCardRefStepKey(
  ref: PersistedCardRef | undefined,
): string | undefined {
  return channelCardRefStepKey(ref);
}

export function parseOutboundProgressCardRef(
  raw: unknown,
): { readonly stepKey: string; readonly ref: PersistedCardRef } | undefined {
  return parseChannelOutboundProgressCardRef(raw, parseNumericMessageId);
}

export function parseQuestionDeliveryReceiptRef(
  raw: unknown,
): { readonly stepKey: string; readonly ref: PersistedCardRef } | undefined {
  return parseChannelQuestionDeliveryReceiptRef(raw, parseNumericMessageId);
}

export function buildCallbackDeferralProbe(
  parsed: ParsedTelegramCallback,
  messageId: number | undefined,
): CardCallbackDeferralProbe {
  return buildChannelCallbackDeferralProbe(parsed, messageId);
}

export function matchesPersistedCardRefProbe(
  ref: PersistedCardRef | undefined,
  probe: CardCallbackDeferralProbe,
): boolean {
  return matchesChannelPersistedCardRefProbe(ref, probe);
}

export function isSamePendingCardTarget(
  a: PendingCardState | undefined,
  b: PendingCardState,
): boolean {
  return isSameChannelPendingCardTarget(a, b);
}

export function matchesPersistedCardState(
  ref: PersistedCardRef | undefined,
  card: PendingCardState,
  requireExactStep = false,
): boolean {
  return matchesChannelPersistedCardState(ref, card, requireExactStep);
}

export function matchesHandledCardRef(
  ref: PersistedCardRef | undefined,
  decisionId: string,
  parsed: ParsedTelegramCallback,
  cbqMessageId: number | undefined,
): boolean {
  return matchesChannelHandledCardRef(ref, decisionId, parsed, cbqMessageId);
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
  return resolveChannelActiveCallbackCardMatch(
    tracked,
    ref,
    parsed,
    cbqMessageId,
  );
}

export function matchesHandledTrackedCard(
  tracked: TrackedCardCallbackView | undefined,
  decisionId: string,
  parsed: ParsedTelegramCallback,
  cbqMessageId: number | undefined,
): boolean {
  return matchesChannelHandledTrackedCard(
    tracked,
    decisionId,
    parsed,
    cbqMessageId,
  );
}

export function resolveCallbackSubmissionPayload(
  parsed: Exclude<ParsedTelegramCallback, { readonly kind: "checkbox_toggle" }>,
  decisionId: string,
  trackedSelections: ReadonlySet<number> | undefined,
  refSelections: readonly number[] | undefined,
):
  | { readonly ok: true; readonly answerText: string; readonly casKey: string }
  | { readonly ok: false; readonly emptySelectionNotice: string } {
  return resolveChannelCallbackSubmissionPayload(
    parsed,
    decisionId,
    trackedSelections,
    refSelections,
  );
}

export function parseColdStartReplayCardHints(
  initialState: Record<string, unknown> | undefined,
): readonly PendingReplayCardHint[] {
  return parseChannelColdStartReplayCardHints(
    initialState,
    parseNumericMessageId,
  );
}

export function matchesPendingReplayCardHint(
  hint: PendingReplayCardHint,
  probe: CardCallbackDeferralProbe,
): boolean {
  return matchesChannelPendingReplayCardHint(hint, probe);
}

export function extractAdapterCardStateRefs(
  adapterState: Record<string, unknown> | undefined,
): {
  readonly activeRef: PersistedCardRef | undefined;
  readonly cachedEntries: readonly {
    readonly stepKey: string;
    readonly ref: PersistedCardRef;
  }[];
} {
  const activeRef = parsePersistedCardRef(adapterState?.active_card_ref);
  const cachedEntries: {
    readonly stepKey: string;
    readonly ref: PersistedCardRef;
  }[] = [];
  const activeStepKey = persistedCardRefStepKey(activeRef);
  if (activeStepKey && activeRef?.messageId !== undefined) {
    cachedEntries.push({ stepKey: activeStepKey, ref: activeRef });
  }
  const progressCard = parseOutboundProgressCardRef(
    adapterState?.outbound_progress,
  );
  if (progressCard) {
    cachedEntries.push(progressCard);
  }
  const receipt = parseQuestionDeliveryReceiptRef(
    adapterState?.pending_question_delivery,
  );
  if (receipt) {
    cachedEntries.push(receipt);
  }
  return { activeRef, cachedEntries };
}
