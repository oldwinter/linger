import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type { AdapterRunContext } from "../../adapter.js";
import {
  buildDingTalkInteractiveCard,
  dingTalkCardDecisionTag,
  type DingTalkPersistedCardRef,
} from "./cards.js";
import { updateDingTalkCard } from "./rest.js";

export interface DingTalkCardContext {
  readonly instanceId: string;
  readonly selected: Set<number>;
  readonly revision: number;
}

export interface DingTalkCardUpdateEntry {
  readonly controller: AbortController;
  attempts: number;
}

export interface DingTalkCardRedrawOptions {
  readonly ctx: AdapterRunContext;
  readonly getPendingCard: () => PendingCardState | undefined;
  readonly getActiveCardRef: () => DingTalkPersistedCardRef | undefined;
  readonly getPendingRedraw: () => Record<string, unknown> | undefined;
  readonly getCardContext: () => DingTalkCardContext | undefined;
  readonly setPendingRedraw: (
    value: Record<string, unknown> | undefined,
  ) => void;
  readonly cardUpdateQueue: Map<string, DingTalkCardUpdateEntry>;
  readonly requireToken: () => string;
  readonly bindingId: string;
  readonly clientSecret: string;
  readonly fetchImpl: typeof fetch;
  readonly baseOriginOverride?: string;
  readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly logger: JsonLogger;
}

function text(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number"
      ? String(value)
      : "";
}

function sameSelection(
  values: readonly number[] | undefined,
  expected: string,
): boolean {
  return [...(values ?? [])].sort((a, b) => a - b).join(",") === expected;
}

/** Schedules durable card redraws while keeping every identity check after the network await. */
export function scheduleDingTalkCardRedraw(
  options: DingTalkCardRedrawOptions,
): void {
  const card = options.getPendingCard();
  const ref = options.getActiveCardRef();
  const redraw = options.getPendingRedraw();
  const context = options.getCardContext();
  if (!card || !ref || !redraw) return;
  const instanceId = text(redraw.messageId) || text(ref.messageId);
  const revision =
    typeof redraw.selectionRevision === "number"
      ? redraw.selectionRevision
      : (context?.revision ?? 0);
  if (
    instanceId !== text(ref.messageId) ||
    (typeof redraw.decisionId === "string" &&
      redraw.decisionId !== ref.decisionId) ||
    (typeof redraw.version === "number" && redraw.version !== ref.version)
  )
    return;
  const key = `${ref.decisionId}:${ref.version}:${instanceId}:${revision}`;
  if (options.cardUpdateQueue.has(key)) return;
  const entry: DingTalkCardUpdateEntry = {
    controller: new AbortController(),
    attempts: 0,
  };
  options.cardUpdateQueue.set(key, entry);
  const selected = context?.selected ?? new Set<number>();
  const selectedKey = [...selected].sort((a, b) => a - b).join(",");
  const run = async (): Promise<void> => {
    let retry = false;
    try {
      const accessToken = options.requireToken();
      await updateDingTalkCard({
        accessToken,
        instanceId,
        card: buildDingTalkInteractiveCard(card, selected, revision),
        fetchImpl: options.fetchImpl,
        signal: AbortSignal.any([options.ctx.signal, entry.controller.signal]),
        baseOriginOverride: options.baseOriginOverride,
        beforeAttempt: options.ctx.verifyBindingActive,
        beforePhysicalSend: options.ctx.verifyBindingActive,
        knownSecrets: [options.clientSecret, accessToken],
      });
      const liveRef = options.getActiveCardRef();
      const liveRedraw = options.getPendingRedraw();
      const liveCard = options.getPendingCard();
      const sameIdentity =
        !entry.controller.signal.aborted &&
        options.cardUpdateQueue.get(key) === entry &&
        liveRef !== undefined &&
        liveRef.tag === dingTalkCardDecisionTag(card.decisionId) &&
        liveRef.decisionId === card.decisionId &&
        liveRef.kind === card.kind &&
        liveRef.version === card.version &&
        text(liveRef.messageId) === instanceId &&
        liveRef.selectionRevision === revision &&
        sameSelection(liveRef.selectedCheckboxes, selectedKey) &&
        liveCard !== undefined &&
        liveCard.decisionId === card.decisionId &&
        liveCard.kind === card.kind &&
        liveCard.version === card.version &&
        (card.kind !== "question" ||
          (liveCard.kind === "question" &&
            liveCard.currentIndex === card.currentIndex)) &&
        (card.kind !== "question" || liveRef.stepIndex === card.currentIndex) &&
        liveRedraw !== undefined &&
        liveRedraw.tag === dingTalkCardDecisionTag(card.decisionId) &&
        text(liveRedraw.messageId) === instanceId &&
        liveRedraw.decisionId === card.decisionId &&
        liveRedraw.kind === card.kind &&
        liveRedraw.version === card.version &&
        (card.kind !== "question" ||
          liveRedraw.stepIndex === card.currentIndex) &&
        liveRedraw.selectionRevision === revision;
      if (!sameIdentity) return;

      const cleared = await options.ctx.onStatus({
        runtimeStatus: "connected",
        adapterStatePatch: { pending_card_redraw: null },
      });
      const currentRef = options.getActiveCardRef();
      const currentRedraw = options.getPendingRedraw();
      const currentCard = options.getPendingCard();
      const stillCurrent =
        cleared === true &&
        !entry.controller.signal.aborted &&
        options.cardUpdateQueue.get(key) === entry &&
        currentRef !== undefined &&
        currentRef.decisionId === card.decisionId &&
        currentRef.kind === card.kind &&
        currentRef.version === card.version &&
        text(currentRef.messageId) === instanceId &&
        currentRef.selectionRevision === revision &&
        currentRef.tag === dingTalkCardDecisionTag(card.decisionId) &&
        (card.kind !== "question" ||
          currentRef.stepIndex === card.currentIndex) &&
        currentCard !== undefined &&
        currentCard.decisionId === card.decisionId &&
        currentCard.kind === card.kind &&
        currentCard.version === card.version &&
        (card.kind !== "question" ||
          (currentCard.kind === "question" &&
            currentCard.currentIndex === card.currentIndex)) &&
        currentRedraw !== undefined &&
        currentRedraw.tag === dingTalkCardDecisionTag(card.decisionId) &&
        currentRedraw.decisionId === card.decisionId &&
        currentRedraw.kind === card.kind &&
        currentRedraw.version === card.version &&
        text(currentRedraw.messageId) === instanceId &&
        currentRedraw.selectionRevision === revision;
      if (stillCurrent) options.setPendingRedraw(undefined);
    } catch (error) {
      if (
        !entry.controller.signal.aborted &&
        !options.ctx.signal.aborted &&
        options.cardUpdateQueue.get(key) === entry &&
        entry.attempts < 3
      ) {
        retry = true;
        entry.attempts += 1;
        await options
          .sleepImpl(
            Math.min(2_000, 250 * 2 ** (entry.attempts - 1)),
            options.ctx.signal,
          )
          .catch(() => undefined);
        if (
          !entry.controller.signal.aborted &&
          !options.ctx.signal.aborted &&
          options.cardUpdateQueue.get(key) === entry
        )
          void run();
        else retry = false;
      } else if (
        !entry.controller.signal.aborted &&
        options.cardUpdateQueue.get(key) === entry
      ) {
        options.logger.log("warn", "channels.dingtalk_card_redraw_failed", {
          binding_id: options.bindingId,
          error_code: error instanceof Error ? error.name : "unknown",
        });
      }
    } finally {
      if (!retry && options.cardUpdateQueue.get(key) === entry)
        options.cardUpdateQueue.delete(key);
    }
  };
  void run();
}
