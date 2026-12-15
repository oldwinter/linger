import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import { isNodeAirgapBlockingOutbound } from "../../../airgap-runtime.js";
import type { AdapterRunContext } from "../../adapter.js";
import {
  buildChannelCallbackDeferralProbe,
  channelCardRefStepKey,
  isSameChannelPendingCardTarget,
  matchesChannelHandledCardRef,
  matchesChannelHandledTrackedCard,
  matchesChannelPendingReplayCardHint,
  matchesChannelPersistedCardState,
  parseChannelColdStartReplayCardHints,
  parseChannelOutboundProgressCardRef,
  parseChannelPersistedCardRef,
  parseChannelQuestionDeliveryReceiptRef,
  parseStringMessageId,
  resolveChannelActiveCallbackCardMatch,
  resolveChannelCallbackSubmissionPayload,
} from "../../card-ref.js";
import {
  buildDiscordCardComponents,
  discordCardDecisionTag,
  parseDiscordCustomId,
  type DiscordPendingReplayHint,
  type DiscordPersistedCardRef,
  type ParsedDiscordCustomId,
} from "./cards.js";
import {
  DISCORD_CHANNEL_TYPE_DM,
  type DiscordActionRowComponent,
  type DiscordInteraction,
} from "./protocol.js";
import {
  patchDiscordMessageComponents,
  postDiscordInteractionCallback,
} from "./rest.js";

interface TrackedDiscordCard {
  readonly state: PendingCardState;
  readonly messageId: string | undefined;
  readonly selectedCheckboxes: Set<number>;
}

const MAX_HANDLED_DISCORD_CARD_STEPS = 200;
const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;
const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
const INTERACTION_CALLBACK_DEFERRED_UPDATE = 6;
const INTERACTION_CALLBACK_UPDATE_MESSAGE = 7;
const DISCORD_FLAG_EPHEMERAL = 1 << 6;

export interface DiscordCardControllerOptions {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly deferredRetryDelayMs: number;
  readonly deferredMaxRetries: number;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly getBotId: () => string;
  readonly getRemoteUserId: () => string | undefined;
  readonly onDmChannelObserved: (channelId: string) => void;
}

/**
 * Manages active Discord ActionRow/Button decision & approval cards,
 * cold-start deferral hydration, checkbox state persistence, and
 * DM-only single-owner INTERACTION_CREATE callbacks.
 */
export class DiscordCardInteractionController {
  readonly #baseOrigin: string;
  readonly #allowedOrigin: string | undefined;
  readonly #botToken: string;
  readonly #fetchImpl: typeof fetch;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #deferredRetryDelayMs: number;
  readonly #deferredMaxRetries: number;
  readonly #getBotId: () => string;
  readonly #getRemoteUserId: () => string | undefined;
  readonly #onDmChannelObserved: (channelId: string) => void;

  readonly #activeCards = new Map<string, TrackedDiscordCard>();
  readonly #sentCardRefsByKey = new Map<string, DiscordPersistedCardRef>();
  readonly #sentCardChunkProgress = new Map<string, number>();
  readonly #handledCardSteps = new Set<string>();
  readonly #initialReplayHints: readonly DiscordPendingReplayHint[];
  #persistedCardRef: DiscordPersistedCardRef | undefined;

  constructor(options: DiscordCardControllerOptions) {
    this.#baseOrigin = options.baseOrigin;
    this.#allowedOrigin = options.allowedOrigin;
    this.#botToken = options.botToken;
    this.#fetchImpl = options.fetchImpl;
    this.#sleepImpl = options.sleepImpl;
    this.#deferredRetryDelayMs = options.deferredRetryDelayMs;
    this.#deferredMaxRetries = options.deferredMaxRetries;
    this.#getBotId = options.getBotId;
    this.#getRemoteUserId = options.getRemoteUserId;
    this.#onDmChannelObserved = options.onDmChannelObserved;

    this.#persistedCardRef = parseChannelPersistedCardRef(
      options.initialState?.active_card_ref,
      parseStringMessageId,
    );
    const persistedKey = channelCardRefStepKey(this.#persistedCardRef);
    if (persistedKey && this.#persistedCardRef?.messageId !== undefined) {
      this.#rememberSentCardRef(persistedKey, this.#persistedCardRef);
    }
    this.#initialReplayHints = parseChannelColdStartReplayCardHints(
      options.initialState,
      parseStringMessageId,
    );
    const progressRef = parseChannelOutboundProgressCardRef(
      options.initialState?.outbound_progress,
      parseStringMessageId,
    );
    if (progressRef) {
      this.#rememberSentCardRef(progressRef.stepKey, progressRef.ref);
    }
    const receiptRef = parseChannelQuestionDeliveryReceiptRef(
      options.initialState?.pending_question_delivery,
      parseStringMessageId,
    );
    if (receiptRef) {
      this.#rememberSentCardRef(receiptRef.stepKey, receiptRef.ref);
    }
    if (options.initialPendingCard) {
      this.syncPendingCard(options.initialPendingCard);
    }
  }

  syncPendingCard(card: PendingCardState | undefined): void {
    if (!card) {
      this.#activeCards.clear();
      this.#persistedCardRef = undefined;
      return;
    }
    const tag = discordCardDecisionTag(card.decisionId);
    const existing = this.#activeCards.get(tag);
    const stepIndex = card.kind === "question" ? card.currentIndex : undefined;
    if (existing && isSameChannelPendingCardTarget(existing.state, card)) {
      this.#activeCards.set(tag, {
        state: card,
        messageId: existing.messageId,
        selectedCheckboxes: existing.selectedCheckboxes,
      });
      return;
    }

    const stepKey = this.#cardStepKey(card);
    const cachedSent = this.#sentCardRefsByKey.get(stepKey);
    const refMatches = matchesChannelPersistedCardState(
      this.#persistedCardRef,
      card,
      false,
    );
    const maxOptions =
      card.kind === "question"
        ? (card.questions[card.currentIndex]?.options.length ?? 0)
        : 0;
    const restoredSelections = new Set<number>();
    if (refMatches && this.#persistedCardRef?.selectedCheckboxes) {
      for (const idx of this.#persistedCardRef.selectedCheckboxes) {
        if (idx >= 0 && idx < maxOptions) restoredSelections.add(idx);
      }
    }
    const messageId =
      cachedSent?.messageId ??
      (refMatches ? this.#persistedCardRef?.messageId : undefined);
    this.#activeCards.clear();
    this.#activeCards.set(tag, {
      state: card,
      messageId,
      selectedCheckboxes: restoredSelections,
    });
    this.#persistedCardRef = {
      tag,
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(restoredSelections.size > 0
        ? {
            selectedCheckboxes: [...restoredSelections].sort((a, b) => a - b),
          }
        : {}),
    };
  }

  getPendingCardStatePatch(
    card: PendingCardState,
  ): Record<string, unknown> | undefined {
    const stepIndex = card.kind === "question" ? card.currentIndex : undefined;
    const stepKey = this.#cardStepKey(card);
    const cachedSent = this.#sentCardRefsByKey.get(stepKey);
    const refMatches = matchesChannelPersistedCardState(
      this.#persistedCardRef,
      card,
      true,
    );
    const messageId =
      (refMatches ? this.#persistedCardRef?.messageId : undefined) ??
      cachedSent?.messageId;
    if (messageId === undefined) return undefined;
    const selectedCheckboxes =
      refMatches && this.#persistedCardRef?.selectedCheckboxes
        ? [...this.#persistedCardRef.selectedCheckboxes]
        : cachedSent?.selectedCheckboxes
          ? [...cachedSent.selectedCheckboxes]
          : [];
    const activeRef: DiscordPersistedCardRef = {
      tag: discordCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      messageId,
      selectedCheckboxes,
    };
    return { active_card_ref: activeRef };
  }

  getSentChunkProgress(card: PendingCardState): number {
    return this.#sentCardChunkProgress.get(this.#cardStepKey(card)) ?? 0;
  }

  recordSentChunkProgress(card: PendingCardState, sentChunks: number): void {
    const key = this.#cardStepKey(card);
    this.#sentCardChunkProgress.delete(key);
    this.#sentCardChunkProgress.set(key, sentChunks);
    while (this.#sentCardChunkProgress.size > 50) {
      const oldest = this.#sentCardChunkProgress.keys().next().value;
      if (oldest === undefined) break;
      this.#sentCardChunkProgress.delete(oldest);
    }
  }

  clearSentChunkProgress(card: PendingCardState): void {
    this.#sentCardChunkProgress.delete(this.#cardStepKey(card));
  }

  recordSentCard(
    card: PendingCardState,
    messageId: string | undefined,
    deferActivation: boolean,
  ): DiscordPersistedCardRef {
    const tag = discordCardDecisionTag(card.decisionId);
    const stepKey = this.#cardStepKey(card);
    const stepIndex = card.kind === "question" ? card.currentIndex : undefined;
    const sentRef: DiscordPersistedCardRef = {
      tag,
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      selectedCheckboxes: [],
    };
    this.#rememberSentCardRef(stepKey, sentRef);
    if (!deferActivation) {
      this.#activeCards.clear();
      this.#activeCards.set(tag, {
        state: card,
        messageId,
        selectedCheckboxes: new Set<number>(),
      });
      this.#persistedCardRef = sentRef;
    }
    return sentRef;
  }

  async handleInteraction(
    ix: DiscordInteraction,
    ctx: AdapterRunContext,
  ): Promise<void> {
    if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;
    if (ix.type !== INTERACTION_TYPE_MESSAGE_COMPONENT) return;
    // Strict DM-only & single-owner enforcement before any side effect.
    if (typeof ix.guild_id === "string" && ix.guild_id.trim() !== "") return;
    if (ix.member !== undefined) return;
    if (
      ix.channel?.type !== undefined &&
      ix.channel.type !== DISCORD_CHANNEL_TYPE_DM
    ) {
      return;
    }
    const actor = ix.user;
    const senderId = typeof actor?.id === "string" ? actor.id.trim() : "";
    const remoteUserId = this.#getRemoteUserId();
    if (!remoteUserId || !senderId || actor?.bot === true) return;
    if (senderId !== remoteUserId) return;

    const channelId =
      ix.channel_id?.trim() ||
      ix.channel?.id?.trim() ||
      ix.message?.channel_id?.trim() ||
      "";
    const ixMessageId = ix.message?.id?.trim();
    if (channelId) {
      this.#onDmChannelObserved(channelId);
    }

    const parsed = parseDiscordCustomId(ix.data?.custom_id);
    if (!parsed) {
      await this.#respondInteractionBestEffort(
        ix,
        { type: INTERACTION_CALLBACK_DEFERRED_UPDATE },
        ctx.signal,
      );
      return;
    }

    let acked = false;
    const ackDeferred = async () => {
      if (acked) return;
      acked = true;
      await this.#respondInteractionBestEffort(
        ix,
        { type: INTERACTION_CALLBACK_DEFERRED_UPDATE },
        ctx.signal,
      );
    };

    // Wait out cold-start outbound replay hydration without deleting buttons or
    // failing Discord's 3-second interaction acknowledgment deadline.
    for (let attempt = 0; attempt <= this.#deferredMaxRetries; attempt += 1) {
      if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;
      const tracked = this.#activeCards.get(parsed.tag);
      const ref =
        this.#persistedCardRef?.tag === parsed.tag
          ? this.#persistedCardRef
          : undefined;
      const match = resolveChannelActiveCallbackCardMatch(
        tracked,
        ref,
        parsed,
        ixMessageId,
      );
      if (match.matched && (tracked || parsed.kind !== "checkbox_toggle")) {
        break;
      }
      if (!this.#shouldDeferInteraction(parsed, ixMessageId, ctx)) {
        break;
      }
      await ackDeferred();
      if (attempt === this.#deferredMaxRetries) {
        return;
      }
      await this.#sleepImpl(this.#deferredRetryDelayMs, ctx.signal).catch(
        () => undefined,
      );
    }

    if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;

    const tracked = this.#activeCards.get(parsed.tag);
    const ref =
      this.#persistedCardRef?.tag === parsed.tag
        ? this.#persistedCardRef
        : undefined;
    const match = resolveChannelActiveCallbackCardMatch(
      tracked,
      ref,
      parsed,
      ixMessageId,
    );
    if (!match.matched) {
      if (this.#shouldDeferInteraction(parsed, ixMessageId, ctx)) {
        await ackDeferred();
        return;
      }
      if (!acked) {
        acked = true;
        await this.#respondInteractionBestEffort(
          ix,
          {
            type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
            data: {
              content: "This prompt is no longer active.",
              flags: DISCORD_FLAG_EPHEMERAL,
            },
          },
          ctx.signal,
        );
      }
      if (channelId && ixMessageId) {
        await this.#patchComponentsBestEffort(
          channelId,
          ixMessageId,
          [],
          ctx.signal,
        );
      }
      return;
    }

    const { decisionId, messageId: matchedMessageId } = match;

    if (parsed.kind === "checkbox_toggle") {
      if (
        !tracked ||
        tracked.state.kind !== "question" ||
        tracked.state.version !== parsed.version ||
        tracked.state.currentIndex !== parsed.stepIndex
      ) {
        await ackDeferred();
        return;
      }
      const currentQuestion = tracked.state.questions[parsed.stepIndex];
      if (
        !currentQuestion ||
        parsed.optionIndex >= currentQuestion.options.length
      ) {
        await ackDeferred();
        return;
      }
      const nextSelections = new Set(tracked.selectedCheckboxes);
      if (nextSelections.has(parsed.optionIndex)) {
        nextSelections.delete(parsed.optionIndex);
      } else {
        nextSelections.add(parsed.optionIndex);
      }
      const sortedSelections = [...nextSelections].sort((a, b) => a - b);
      const nextRef: DiscordPersistedCardRef = {
        tag: parsed.tag,
        decisionId,
        kind: "question",
        version: tracked.state.version,
        stepIndex: parsed.stepIndex,
        messageId: matchedMessageId,
        selectedCheckboxes: sortedSelections,
      };
      const saved = await ctx.onStatus({
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        adapterStatePatch: {
          ...(channelId ? { dm_channel_id: channelId } : {}),
          active_card_ref: nextRef,
        },
      });
      if (saved === false) {
        await ackDeferred();
        return;
      }
      tracked.selectedCheckboxes.clear();
      for (const idx of nextSelections) tracked.selectedCheckboxes.add(idx);
      this.#persistedCardRef = nextRef;

      const updatedComponents = buildDiscordCardComponents(
        tracked.state,
        tracked.selectedCheckboxes,
      );
      if (updatedComponents) {
        if (!acked) {
          acked = true;
          await this.#respondInteractionBestEffort(
            ix,
            {
              type: INTERACTION_CALLBACK_UPDATE_MESSAGE,
              data: { components: updatedComponents },
            },
            ctx.signal,
          );
        } else if (channelId) {
          await this.#patchComponentsBestEffort(
            channelId,
            matchedMessageId,
            updatedComponents,
            ctx.signal,
          );
        }
      } else {
        await ackDeferred();
      }
      return;
    }

    if (!ctx.onCardAction) {
      await ackDeferred();
      return;
    }

    const submission = resolveChannelCallbackSubmissionPayload(
      parsed,
      decisionId,
      tracked?.selectedCheckboxes,
      ref?.selectedCheckboxes,
    );
    if (!submission.ok) {
      if (!acked) {
        acked = true;
        await this.#respondInteractionBestEffort(
          ix,
          {
            type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
            data: {
              content: submission.emptySelectionNotice,
              flags: DISCORD_FLAG_EPHEMERAL,
            },
          },
          ctx.signal,
        );
      }
      return;
    }

    const { answerText, casKey } = submission;
    if (this.#handledCardSteps.has(casKey)) {
      if (!acked) {
        acked = true;
        await this.#respondInteractionBestEffort(
          ix,
          {
            type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
            data: {
              content: "Already submitted.",
              flags: DISCORD_FLAG_EPHEMERAL,
            },
          },
          ctx.signal,
        );
      }
      return;
    }
    this.#rememberHandledCardStep(casKey);

    // Immediately acknowledge within Discord's 3-second interaction deadline.
    await ackDeferred();

    const botId = this.#getBotId();
    let outcome = await ctx.onCardAction({
      externalId: `ix:${botId || "discord"}:${ix.id}`,
      senderExternalId: senderId,
      decisionId,
      expectedVersion: parsed.version,
      ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
      answerText,
      ...(channelId ? { adapterStatePatch: { dm_channel_id: channelId } } : {}),
    });

    for (
      let retry = 0;
      outcome === "deferred" &&
      retry < this.#deferredMaxRetries &&
      !ctx.signal.aborted &&
      !isNodeAirgapBlockingOutbound();
      retry += 1
    ) {
      await this.#sleepImpl(this.#deferredRetryDelayMs, ctx.signal).catch(
        () => undefined,
      );
      if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) break;
      outcome = await ctx.onCardAction({
        externalId: `ix:${botId || "discord"}:${ix.id}`,
        senderExternalId: senderId,
        decisionId,
        expectedVersion: parsed.version,
        ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
        answerText,
        ...(channelId
          ? { adapterStatePatch: { dm_channel_id: channelId } }
          : {}),
      });
    }

    if (outcome === "deferred" || outcome === "error") {
      this.#handledCardSteps.delete(casKey);
      return;
    }

    if (
      channelId &&
      (outcome === "submitted" ||
        outcome === "next_question" ||
        outcome === "stale" ||
        outcome === "invalid")
    ) {
      await this.#patchComponentsBestEffort(
        channelId,
        matchedMessageId,
        [],
        ctx.signal,
      );
    }
    if (
      outcome === "submitted" ||
      outcome === "stale" ||
      outcome === "invalid"
    ) {
      if (
        matchesChannelHandledTrackedCard(
          this.#activeCards.get(parsed.tag),
          decisionId,
          parsed,
          ixMessageId,
        )
      ) {
        this.#activeCards.delete(parsed.tag);
      }
      if (
        matchesChannelHandledCardRef(
          this.#persistedCardRef,
          decisionId,
          parsed,
          ixMessageId,
        )
      ) {
        this.#persistedCardRef = undefined;
      }
    }
  }

  #shouldDeferInteraction(
    parsed: ParsedDiscordCustomId,
    messageId: string | undefined,
    ctx: AdapterRunContext,
  ): boolean {
    if (!messageId) return false;
    const probe = buildChannelCallbackDeferralProbe(parsed, messageId);
    if (ctx.shouldDeferCardCallback) {
      return ctx.shouldDeferCardCallback(probe);
    }
    return this.#initialReplayHints.some((hint) =>
      matchesChannelPendingReplayCardHint(hint, probe),
    );
  }

  async #respondInteractionBestEffort(
    ix: DiscordInteraction,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      !ix.id ||
      !ix.token ||
      signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    try {
      await postDiscordInteractionCallback({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        interactionId: ix.id,
        interactionToken: ix.token,
        payload,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort interaction acknowledgement.
    }
  }

  async #patchComponentsBestEffort(
    channelId: string,
    messageId: string,
    components: readonly DiscordActionRowComponent[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || isNodeAirgapBlockingOutbound()) return;
    try {
      await patchDiscordMessageComponents({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        channelId,
        messageId,
        components,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort button cleanup.
    }
  }

  #cardStepKey(state: PendingCardState): string {
    const step = state.kind === "question" ? String(state.currentIndex) : "ap";
    return `${state.decisionId}:${String(state.version)}:${step}`;
  }

  #rememberSentCardRef(key: string, ref: DiscordPersistedCardRef): void {
    this.#sentCardRefsByKey.delete(key);
    this.#sentCardRefsByKey.set(key, ref);
    while (this.#sentCardRefsByKey.size > 50) {
      const oldest = this.#sentCardRefsByKey.keys().next().value;
      if (oldest === undefined) break;
      this.#sentCardRefsByKey.delete(oldest);
    }
  }

  #rememberHandledCardStep(key: string): void {
    this.#handledCardSteps.delete(key);
    this.#handledCardSteps.add(key);
    while (this.#handledCardSteps.size > MAX_HANDLED_DISCORD_CARD_STEPS) {
      const oldest = this.#handledCardSteps.values().next().value;
      if (oldest === undefined) break;
      this.#handledCardSteps.delete(oldest);
    }
  }
}
