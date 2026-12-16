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
  parsePersistedCheckboxUiSync,
  reconcilePendingCheckboxSync,
  resolveFailedCheckboxCommit,
  serializeCheckboxUiSync,
  writeAdapterStatusDetailed,
  type CheckboxSyncHost,
  type PersistedCheckboxUiSync,
  type StrictComponentPatchResult,
  type TrackedDiscordCardState,
} from "./checkbox-sync.js";
import {
  DISCORD_CHANNEL_TYPE_DM,
  DISCORD_INTERACTION_ACK_DEADLINE_MS,
  DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
  DiscordApiError,
  type DiscordActionRowComponent,
  type DiscordInteraction,
} from "./protocol.js";
import {
  patchDiscordMessageComponents,
  postDiscordInteractionCallback,
  postDiscordInteractionFollowup,
} from "./rest.js";
import { constantTimeStringEqual } from "../../reaction-approval-lingerx.js";

type TrackedDiscordCard = TrackedDiscordCardState;

export interface PreparedDiscordInteraction {
  readonly ix: DiscordInteraction;
  readonly parsed: ParsedDiscordCustomId | undefined;
  readonly senderId: string;
  readonly channelId: string;
  readonly ixMessageId: string | undefined;
  readonly receivedAtMs: number;
  readonly enqueuedCardMatched: boolean;
  readonly enqueuedSelectionRevision: number | undefined;
  readonly enqueuedInteractionEpoch: number | undefined;
  readonly enqueuedWhileUiSyncPending: boolean;
  readonly enqueuedRevisionMismatch: boolean;
}

const MAX_HANDLED_DISCORD_CARD_STEPS = 200;
const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;
const INTERACTION_CALLBACK_CHANNEL_MESSAGE = 4;
const INTERACTION_CALLBACK_DEFERRED_UPDATE = 6;
const DISCORD_FLAG_EPHEMERAL = 1 << 6;

export interface DiscordCardControllerOptions {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly nowMs?: () => number;
  readonly ackDeadlineMs?: number;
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
  readonly #nowMs: () => number;
  readonly #ackDeadlineMs: number;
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
  #pendingCheckboxSync: PersistedCheckboxUiSync | undefined;

  constructor(options: DiscordCardControllerOptions) {
    this.#baseOrigin = options.baseOrigin;
    this.#allowedOrigin = options.allowedOrigin;
    this.#botToken = options.botToken;
    this.#fetchImpl = options.fetchImpl;
    this.#sleepImpl = options.sleepImpl;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#ackDeadlineMs = Math.max(
      1,
      Math.min(
        options.ackDeadlineMs ?? DISCORD_INTERACTION_ACK_DEADLINE_MS,
        DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
      ),
    );
    this.#deferredRetryDelayMs = options.deferredRetryDelayMs;
    this.#deferredMaxRetries = options.deferredMaxRetries;
    this.#getBotId = options.getBotId;
    this.#getRemoteUserId = options.getRemoteUserId;
    this.#onDmChannelObserved = options.onDmChannelObserved;

    this.#initialReplayHints = parseChannelColdStartReplayCardHints(
      options.initialState,
      parseStringMessageId,
    );
    this.syncAdapterCardState(options.initialState);
    if (options.initialPendingCard) {
      this.syncPendingCard(options.initialPendingCard);
    }
  }

  syncAdapterCardState(
    adapterState: Record<string, unknown> | undefined,
  ): void {
    if (!adapterState) return;
    const parsedRef = parseChannelPersistedCardRef(
      adapterState.active_card_ref,
      parseStringMessageId,
    );
    this.#persistedCardRef = parsedRef;
    this.#pendingCheckboxSync = parsePersistedCheckboxUiSync(
      adapterState.checkbox_ui_sync,
    );
    const persistedKey = channelCardRefStepKey(parsedRef);
    if (persistedKey && parsedRef?.messageId !== undefined) {
      this.#rememberSentCardRef(persistedKey, parsedRef);
    }
    const progressRef = parseChannelOutboundProgressCardRef(
      adapterState.outbound_progress,
      parseStringMessageId,
    );
    if (progressRef) {
      this.#rememberSentCardRef(progressRef.stepKey, progressRef.ref);
    }
    const receiptRef = parseChannelQuestionDeliveryReceiptRef(
      adapterState.pending_question_delivery,
      parseStringMessageId,
    );
    if (receiptRef) {
      this.#rememberSentCardRef(receiptRef.stepKey, receiptRef.ref);
    }
  }

  syncPendingCard(card: PendingCardState | undefined): void {
    if (!card) {
      this.#activeCards.clear();
      this.#persistedCardRef = undefined;
      this.#pendingCheckboxSync = undefined;
      return;
    }
    const tag = discordCardDecisionTag(card.decisionId);
    const existing = this.#activeCards.get(tag);
    const stepIndex = card.kind === "question" ? card.currentIndex : undefined;
    const stepKey = this.#cardStepKey(card);
    const cachedSent = this.#sentCardRefsByKey.get(stepKey);
    const exactRefMatches = matchesChannelPersistedCardState(
      this.#persistedCardRef,
      card,
      true,
    );
    const refMatches =
      exactRefMatches ||
      matchesChannelPersistedCardState(this.#persistedCardRef, card, false);
    const messageId =
      (exactRefMatches ? this.#persistedCardRef?.messageId : undefined) ??
      cachedSent?.messageId ??
      (refMatches ? this.#persistedCardRef?.messageId : undefined);
    if (
      existing &&
      isSameChannelPendingCardTarget(existing.state, card) &&
      (existing.messageId !== undefined || messageId === undefined) &&
      (!exactRefMatches ||
        this.#persistedCardRef?.messageId === undefined ||
        existing.messageId === this.#persistedCardRef.messageId)
    ) {
      this.#activeCards.set(tag, {
        state: card,
        messageId: existing.messageId,
        selectedCheckboxes: existing.selectedCheckboxes,
        selectionRevision: existing.selectionRevision,
        interactionEpoch: existing.interactionEpoch,
        uiSyncPending: existing.uiSyncPending,
      });
      return;
    }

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
    const restoredRevision =
      (refMatches ? this.#persistedCardRef?.selectionRevision : undefined) ??
      cachedSent?.selectionRevision ??
      0;
    const syncMatches =
      card.kind === "question" &&
      messageId !== undefined &&
      this.#hasPendingCheckboxSyncFor(
        card.decisionId,
        card.version,
        card.currentIndex,
        messageId,
      );
    const uiSyncPending = Boolean(
      (refMatches && this.#persistedCardRef?.uiSyncPending) || syncMatches,
    );
    if (!syncMatches) {
      this.#pendingCheckboxSync = undefined;
    }
    this.#activeCards.clear();
    this.#activeCards.set(tag, {
      state: card,
      messageId,
      selectedCheckboxes: restoredSelections,
      selectionRevision: restoredRevision,
      interactionEpoch: 0,
      uiSyncPending,
    });
    const nextRef: DiscordPersistedCardRef = {
      tag,
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(card.kind === "question"
        ? {
            selectedCheckboxes: [...restoredSelections].sort((a, b) => a - b),
            selectionRevision: restoredRevision,
          }
        : {}),
      ...(uiSyncPending ? { uiSyncPending: true } : {}),
    };
    this.#persistedCardRef = nextRef;
    if (messageId !== undefined) {
      this.#rememberSentCardRef(stepKey, nextRef);
    }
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
    const selectionRevision =
      (refMatches ? this.#persistedCardRef?.selectionRevision : undefined) ??
      cachedSent?.selectionRevision;
    const activeRef: DiscordPersistedCardRef = {
      tag: discordCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      messageId,
      selectedCheckboxes,
      ...(selectionRevision !== undefined ? { selectionRevision } : {}),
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
      ...(card.kind === "question" ? { selectionRevision: 0 } : {}),
    };
    this.#rememberSentCardRef(stepKey, sentRef);
    if (!deferActivation) {
      this.#activeCards.clear();
      this.#activeCards.set(tag, {
        state: card,
        messageId,
        selectedCheckboxes: new Set<number>(),
        selectionRevision: 0,
        interactionEpoch: 0,
        uiSyncPending: false,
      });
      this.#persistedCardRef = sentRef;
      this.#pendingCheckboxSync = undefined;
    }
    return sentRef;
  }

  /**
   * Synchronously validates DM-only, single-owner, and runner liveness gates
   * with zero I/O so the caller can dispatch an immediate independent ACK
   * outside any serial business/persistence queue.
   */
  prepareInteraction(
    ix: DiscordInteraction,
    ctx: AdapterRunContext,
    runSignal?: AbortSignal,
  ): PreparedDiscordInteraction | undefined {
    const signal = runSignal ?? ctx.signal;
    if (
      signal.aborted ||
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return undefined;
    }
    if (ix.type !== INTERACTION_TYPE_MESSAGE_COMPONENT) return undefined;
    // Strict DM-only & single-owner enforcement before any side effect.
    if (typeof ix.guild_id === "string" && ix.guild_id.trim() !== "") {
      return undefined;
    }
    if (ix.member !== undefined) return undefined;
    if (
      ix.channel?.type !== undefined &&
      ix.channel.type !== DISCORD_CHANNEL_TYPE_DM
    ) {
      return undefined;
    }
    const ixId = typeof ix.id === "string" ? ix.id.trim() : "";
    const ixToken = typeof ix.token === "string" ? ix.token.trim() : "";
    if (!ixId || !ixToken) return undefined;

    const actor = ix.user;
    const senderId = typeof actor?.id === "string" ? actor.id.trim() : "";
    const remoteUserId = this.#getRemoteUserId();
    if (!remoteUserId || !senderId || actor?.bot === true) return undefined;
    if (!constantTimeStringEqual(senderId, remoteUserId)) return undefined;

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
    let enqueuedCardMatched = false;
    let enqueuedSelectionRevision: number | undefined;
    let enqueuedInteractionEpoch: number | undefined;
    let enqueuedWhileUiSyncPending = false;
    let enqueuedRevisionMismatch = false;
    if (
      parsed &&
      (parsed.kind === "checkbox_toggle" || parsed.kind === "checkbox_submit")
    ) {
      const tracked = this.#activeCards.get(parsed.tag);
      const ref =
        this.#persistedCardRef?.tag === parsed.tag
          ? this.#persistedCardRef
          : undefined;
      const arrivalMatch = resolveChannelActiveCallbackCardMatch(
        tracked,
        ref,
        parsed,
        ixMessageId,
      );
      if (arrivalMatch.matched) {
        enqueuedCardMatched = true;
        enqueuedSelectionRevision =
          tracked?.selectionRevision ?? ref?.selectionRevision ?? 0;
        enqueuedInteractionEpoch = tracked?.interactionEpoch;
        enqueuedWhileUiSyncPending = Boolean(
          tracked?.uiSyncPending === true ||
          ref?.uiSyncPending === true ||
          this.#hasPendingCheckboxSyncFor(
            arrivalMatch.decisionId,
            parsed.version,
            parsed.stepIndex,
            arrivalMatch.messageId,
          ),
        );
        enqueuedRevisionMismatch =
          parsed.kind === "checkbox_submit" &&
          parsed.selectionRevision !== undefined &&
          parsed.selectionRevision !== enqueuedSelectionRevision;
      }
    }

    return {
      ix,
      parsed,
      senderId,
      channelId,
      ixMessageId,
      receivedAtMs: this.#nowMs(),
      enqueuedCardMatched,
      enqueuedSelectionRevision,
      enqueuedInteractionEpoch,
      enqueuedWhileUiSyncPending,
      enqueuedRevisionMismatch,
    };
  }

  #remainingAckWindowMs(receivedAtMs: number): number {
    return this.#ackDeadlineMs - (this.#nowMs() - receivedAtMs);
  }

  /**
   * Immediately sends a Discord DEFERRED_UPDATE (type 6) ACK outside the
   * serial queue under a strict <= 3s deadline from interaction arrival.
   * Returns true ONLY when Discord confirmed the ACK within the deadline while
   * the runner remained active; any failure, timeout, abort, or airgap returns
   * false so callers MUST NOT persist selections or submit decisions.
   */
  async ackInteractionDeferred(
    prepared: PreparedDiscordInteraction,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { ix, receivedAtMs } = prepared;
    const remainingMs = this.#remainingAckWindowMs(receivedAtMs);
    if (
      !ix.id ||
      !ix.token ||
      remainingMs <= 0 ||
      signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return false;
    }
    const ackSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(remainingMs),
    ]);
    try {
      await postDiscordInteractionCallback({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        interactionId: ix.id,
        interactionToken: ix.token,
        payload: { type: INTERACTION_CALLBACK_DEFERRED_UPDATE },
        timeoutMs: remainingMs,
        abortSignal: ackSignal,
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      return false;
    }
    return (
      !signal.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      this.#nowMs() - receivedAtMs <= this.#ackDeadlineMs
    );
  }

  /**
   * Immediately rejects an overflowing click with a bounded Type 4 ephemeral
   * notice without enqueueing work or persisting state.
   */
  async replyInteractionBusy(
    prepared: PreparedDiscordInteraction,
    signal: AbortSignal,
  ): Promise<void> {
    const { ix, receivedAtMs } = prepared;
    const remainingMs = this.#remainingAckWindowMs(receivedAtMs);
    if (
      !ix.id ||
      !ix.token ||
      remainingMs <= 0 ||
      signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    const ackSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(remainingMs),
    ]);
    try {
      await postDiscordInteractionCallback({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        interactionId: ix.id,
        interactionToken: ix.token,
        payload: {
          type: INTERACTION_CALLBACK_CHANNEL_MESSAGE,
          data: {
            content:
              "Too many button clicks in progress. Please wait a moment and try again.",
            flags: DISCORD_FLAG_EPHEMERAL,
          },
        },
        timeoutMs: remainingMs,
        abortSignal: ackSignal,
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort bounded busy feedback.
    }
  }

  async handleInteraction(
    ix: DiscordInteraction,
    ctx: AdapterRunContext,
    runSignal?: AbortSignal,
  ): Promise<void> {
    const signal = runSignal ?? ctx.signal;
    const prepared = this.prepareInteraction(ix, ctx, signal);
    if (!prepared) return;
    const acked = await this.ackInteractionDeferred(prepared, signal);
    if (!acked) return;
    await this.processAckedInteraction(prepared, ctx, signal);
  }

  async processAckedInteraction(
    prepared: PreparedDiscordInteraction,
    ctx: AdapterRunContext,
    runSignal?: AbortSignal,
  ): Promise<void> {
    const signal = runSignal ?? ctx.signal;
    const isAborted = (): boolean =>
      signal.aborted || ctx.signal.aborted || isNodeAirgapBlockingOutbound();
    if (isAborted()) return;

    const { ix, parsed, senderId, channelId, ixMessageId } = prepared;
    if (!parsed) {
      return;
    }

    // Wait out cold-start outbound replay or uncommitted question WAL hydration
    // without deleting buttons (ACK already completed independently above).
    for (let attempt = 0; attempt <= this.#deferredMaxRetries; attempt += 1) {
      if (isAborted()) return;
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
      if (attempt === this.#deferredMaxRetries) {
        return;
      }
      await this.#sleepImpl(this.#deferredRetryDelayMs, signal).catch(
        () => undefined,
      );
    }

    if (isAborted()) return;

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
        return;
      }
      if (channelId && ixMessageId) {
        await this.#patchComponentsBestEffort(
          channelId,
          ixMessageId,
          [],
          signal,
        );
      }
      await this.#sendEphemeralFollowupBestEffort(
        ix,
        "This prompt is no longer active.",
        signal,
      );
      return;
    }

    const { decisionId, messageId: matchedMessageId } = match;

    if (
      (parsed.kind === "checkbox_toggle" ||
        parsed.kind === "checkbox_submit") &&
      (tracked?.uiSyncPending === true ||
        ref?.uiSyncPending === true ||
        this.#hasPendingCheckboxSyncFor(
          decisionId,
          parsed.version,
          parsed.stepIndex,
          matchedMessageId,
        ))
    ) {
      await reconcilePendingCheckboxSync(this.#checkboxSyncHost(), {
        ix,
        parsed,
        tracked,
        ref,
        decisionId,
        channelId,
        matchedMessageId,
        ctx,
        signal,
        isAborted,
      });
      return;
    }

    if (parsed.kind === "checkbox_toggle") {
      if (
        !tracked ||
        tracked.state.kind !== "question" ||
        tracked.state.version !== parsed.version ||
        tracked.state.currentIndex !== parsed.stepIndex
      ) {
        return;
      }
      const currentQuestion = tracked.state.questions[parsed.stepIndex];
      if (
        !currentQuestion ||
        parsed.optionIndex >= currentQuestion.options.length
      ) {
        return;
      }
      if (isAborted()) return;
      if (ctx.verifyBindingActive) {
        const authorized = await ctx
          .verifyBindingActive(signal)
          .catch(() => false);
        if (!authorized || isAborted()) {
          tracked.interactionEpoch += 1;
          return;
        }
      }
      const prevSelections = [...tracked.selectedCheckboxes].sort(
        (a, b) => a - b,
      );
      const nextSelections = new Set(tracked.selectedCheckboxes);
      if (nextSelections.has(parsed.optionIndex)) {
        nextSelections.delete(parsed.optionIndex);
      } else {
        nextSelections.add(parsed.optionIndex);
      }
      const sortedSelections = [...nextSelections].sort((a, b) => a - b);
      const prevRevision = tracked.selectionRevision;
      const nextRevision =
        Math.max(
          prevRevision,
          this.#persistedCardRef?.selectionRevision ?? 0,
          this.#pendingCheckboxSync?.targetRevision ?? 0,
        ) + 1;
      const updatedComponents = buildDiscordCardComponents(
        tracked.state,
        nextSelections,
        nextRevision,
      );
      if (!channelId || !updatedComponents) {
        return;
      }
      const isCardStillCurrent = (): boolean => {
        const liveTracked = this.#activeCards.get(parsed.tag);
        return Boolean(
          liveTracked === tracked &&
          liveTracked.state.kind === "question" &&
          liveTracked.state.version === parsed.version &&
          liveTracked.state.currentIndex === parsed.stepIndex &&
          liveTracked.messageId === matchedMessageId,
        );
      };
      const pendingSync: PersistedCheckboxUiSync = {
        tag: parsed.tag,
        decisionId,
        version: tracked.state.version,
        stepIndex: parsed.stepIndex,
        messageId: matchedMessageId,
        confirmedCheckboxes: prevSelections,
        targetCheckboxes: sortedSelections,
        confirmedRevision: prevRevision,
        targetRevision: nextRevision,
      };
      // Phase 1: Durably record in-flight UI sync intent BEFORE PATCHing
      // Discord without mutating the confirmed `active_card_ref` snapshot.
      const preSave = await writeAdapterStatusDetailed(ctx, {
        runtimeStatus: "connected",
        preserveRuntimeStatus: true,
        adapterStatePatch: {
          dm_channel_id: channelId,
          checkbox_ui_sync: serializeCheckboxUiSync(pendingSync),
        },
      });
      if (!preSave.ok || isAborted() || !isCardStillCurrent()) {
        if (isCardStillCurrent()) {
          tracked.interactionEpoch += 1;
        }
        if (!isAborted()) {
          await this.#sendEphemeralFollowupBestEffort(
            ix,
            "Could not update selection right now. Please tap again.",
            signal,
          );
        }
        return;
      }
      this.#pendingCheckboxSync = pendingSync;
      tracked.uiSyncPending = true;

      // Phase 2: PATCH the Discord message UI and require confirmation before
      // committing the new selection snapshot (never swallow 429 or errors).
      const patchRes = await this.#patchComponentsStrict(
        channelId,
        matchedMessageId,
        updatedComponents,
        signal,
      );
      if (!patchRes.ok) {
        if (isCardStillCurrent()) {
          tracked.interactionEpoch += 1;
        }
        // Fresh toggle (verified no prior pending reconcile existed): clear
        // `checkbox_ui_sync` ONLY on confirmed non-mutation (e.g. 429/4xx).
        if (patchRes.confirmedUnchanged && !isAborted()) {
          const clearRes = await writeAdapterStatusDetailed(ctx, {
            runtimeStatus: "connected",
            preserveRuntimeStatus: true,
            adapterStatePatch: { checkbox_ui_sync: null },
          });
          if (clearRes.ok && isCardStillCurrent()) {
            this.#pendingCheckboxSync = undefined;
            tracked.uiSyncPending = false;
          }
        }
        if (!isAborted()) {
          await this.#sendEphemeralFollowupBestEffort(
            ix,
            patchRes.rateLimited
              ? "Rate limited while updating selection. Please tap again."
              : "Could not confirm selection update. Please tap again.",
            signal,
          );
        }
        return;
      }

      if (isAborted() || !isCardStillCurrent()) {
        return;
      }

      // Phase 3: Discord UI is confirmed updated; durably commit confirmed
      // `active_card_ref` and clear `checkbox_ui_sync`.
      const nextRef: DiscordPersistedCardRef = {
        tag: parsed.tag,
        decisionId,
        kind: "question",
        version: tracked.state.version,
        stepIndex: parsed.stepIndex,
        messageId: matchedMessageId,
        selectedCheckboxes: sortedSelections,
        selectionRevision: nextRevision,
      };
      const saveRes = await writeAdapterStatusDetailed(ctx, {
        runtimeStatus: "connected",
        preserveRuntimeStatus: true,
        adapterStatePatch: {
          dm_channel_id: channelId,
          active_card_ref: nextRef,
          checkbox_ui_sync: null,
        },
      });
      if (!saveRes.ok) {
        await resolveFailedCheckboxCommit(this.#checkboxSyncHost(), {
          ix,
          parsed,
          tracked,
          decisionId,
          channelId,
          matchedMessageId,
          maxOptions: currentQuestion.options.length,
          prevSelections,
          sortedSelections,
          nextRevision,
          pendingSync,
          nextRef,
          saveRes,
          ctx,
          signal,
          isAborted,
          isCardStillCurrent,
        });
        return;
      }
      if (!isCardStillCurrent()) {
        return;
      }
      tracked.selectedCheckboxes.clear();
      for (const idx of nextSelections) tracked.selectedCheckboxes.add(idx);
      tracked.selectionRevision = nextRevision;
      tracked.interactionEpoch += 1;
      tracked.uiSyncPending = false;
      this.#pendingCheckboxSync = undefined;
      this.#persistedCardRef = nextRef;
      return;
    }

    if (!ctx.onCardAction) {
      return;
    }

    if (parsed.kind === "checkbox_submit") {
      const authoritativeRevision =
        tracked?.selectionRevision ?? ref?.selectionRevision ?? 0;
      const staleCustomIdRevision =
        parsed.selectionRevision !== undefined &&
        parsed.selectionRevision !== authoritativeRevision;
      const arrivedWhilePending = prepared.enqueuedWhileUiSyncPending;
      const arrivedWithStaleRevision = prepared.enqueuedRevisionMismatch;
      const revisionChangedInQueue =
        prepared.enqueuedSelectionRevision !== undefined &&
        prepared.enqueuedSelectionRevision !== authoritativeRevision;
      const epochChangedInQueue =
        prepared.enqueuedInteractionEpoch !== undefined &&
        tracked !== undefined &&
        prepared.enqueuedInteractionEpoch !== tracked.interactionEpoch;
      if (
        arrivedWhilePending ||
        arrivedWithStaleRevision ||
        staleCustomIdRevision ||
        revisionChangedInQueue ||
        epochChangedInQueue
      ) {
        await this.#sendEphemeralFollowupBestEffort(
          ix,
          "Selections changed before your submit was processed. Please review and tap Submit again.",
          signal,
        );
        return;
      }
    }

    const submission = resolveChannelCallbackSubmissionPayload(
      parsed,
      decisionId,
      tracked?.selectedCheckboxes,
      ref?.selectedCheckboxes,
    );
    if (!submission.ok) {
      await this.#sendEphemeralFollowupBestEffort(
        ix,
        submission.emptySelectionNotice,
        signal,
      );
      return;
    }

    const { answerText, casKey } = submission;
    if (this.#handledCardSteps.has(casKey)) {
      await this.#sendEphemeralFollowupBestEffort(
        ix,
        "Already submitted.",
        signal,
      );
      return;
    }
    if (isAborted()) return;
    this.#rememberHandledCardStep(casKey);

    const botId = this.#getBotId();
    const actionPayload = {
      externalId: `ix:${botId || "discord"}:${ix.id}`,
      senderExternalId: senderId,
      decisionId,
      expectedVersion: parsed.version,
      ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
      answerText,
      ...(channelId
        ? {
            adapterStatePatch: {
              dm_channel_id: channelId,
              checkbox_ui_sync: null,
            },
          }
        : { adapterStatePatch: { checkbox_ui_sync: null } }),
      signal,
    };
    let outcome = await ctx.onCardAction(actionPayload);

    for (
      let retry = 0;
      outcome === "deferred" &&
      retry < this.#deferredMaxRetries &&
      !isAborted();
      retry += 1
    ) {
      await this.#sleepImpl(this.#deferredRetryDelayMs, signal).catch(
        () => undefined,
      );
      if (isAborted()) break;
      outcome = await ctx.onCardAction(actionPayload);
    }

    if (outcome === "deferred" || outcome === "error" || isAborted()) {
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
        signal,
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
      if (
        parsed.kind !== "approval" &&
        this.#hasPendingCheckboxSyncFor(
          decisionId,
          parsed.version,
          parsed.stepIndex,
          matchedMessageId,
        )
      ) {
        this.#pendingCheckboxSync = undefined;
      }
    }
  }

  #checkboxSyncHost(): CheckboxSyncHost {
    return {
      getPendingSync: () => this.#pendingCheckboxSync,
      setPendingSync: (sync) => {
        this.#pendingCheckboxSync = sync;
      },
      setPersistedCardRef: (ref) => {
        this.#persistedCardRef = ref;
      },
      isCardStillCurrent: (tracked, tag, version, stepIndex, messageId) => {
        const liveTracked = this.#activeCards.get(tag);
        return Boolean(
          liveTracked === tracked &&
          liveTracked.state.kind === "question" &&
          liveTracked.state.version === version &&
          liveTracked.state.currentIndex === stepIndex &&
          liveTracked.messageId === messageId,
        );
      },
      patchComponentsStrict: (channelId, messageId, components, signal) =>
        this.#patchComponentsStrict(channelId, messageId, components, signal),
      sendEphemeralFollowup: (ix, content, signal) =>
        this.#sendEphemeralFollowupBestEffort(ix, content, signal),
    };
  }

  #hasPendingCheckboxSyncFor(
    decisionId: string,
    version: number,
    stepIndex: number,
    messageId: string,
  ): boolean {
    const pending = this.#pendingCheckboxSync;
    if (!pending) return false;
    return (
      pending.decisionId === decisionId &&
      pending.version === version &&
      pending.stepIndex === stepIndex &&
      pending.messageId === messageId
    );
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

  async #sendEphemeralFollowupBestEffort(
    ix: DiscordInteraction,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const appId = ix.application_id?.trim() || this.#getBotId().trim();
    if (
      !appId ||
      !ix.token ||
      signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    try {
      await postDiscordInteractionFollowup({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        applicationId: appId,
        interactionToken: ix.token,
        payload: { content, flags: DISCORD_FLAG_EPHEMERAL },
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort ephemeral notice after DEFERRED_UPDATE ACK.
    }
  }

  async #patchComponentsStrict(
    channelId: string,
    messageId: string,
    components: readonly DiscordActionRowComponent[],
    signal?: AbortSignal,
  ): Promise<StrictComponentPatchResult> {
    if (signal?.aborted || isNodeAirgapBlockingOutbound()) {
      return { ok: false, confirmedUnchanged: true, rateLimited: false };
    }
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
      return { ok: true };
    } catch (err) {
      if (err instanceof DiscordApiError) {
        if (err.httpStatus === 429) {
          return { ok: false, confirmedUnchanged: true, rateLimited: true };
        }
        if (
          err.httpStatus >= 400 &&
          err.httpStatus < 500 &&
          err.httpStatus !== 408
        ) {
          return { ok: false, confirmedUnchanged: true, rateLimited: false };
        }
      }
      return { ok: false, confirmedUnchanged: false, rateLimited: false };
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
