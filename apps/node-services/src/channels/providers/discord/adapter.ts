import { isRecord, sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import {
  formatChannelPairedGreeting,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
} from "../../../airgap-runtime.js";
import type {
  AdapterRunContext,
  ChannelAdapter,
  InboundChannelMessage,
  OutboundBeforeAttemptCheck,
  OutboundBeforePhysicalSendHook,
  OutboundChannelCard,
  OutboundChannelMedia,
  OutboundChannelMessage,
  OutboundDisarmPhysicalSendHook,
  SendOutcome,
  SendPreflight,
} from "../../adapter.js";
import { constantTimeStringEqual } from "../../reaction-approval-lingerx.js";
import { buildDiscordCardComponents } from "./cards.js";
import {
  DiscordGatewayClient,
  type DiscordWebSocketFactory,
} from "./gateway.js";
import {
  DiscordCardInteractionController,
  type PreparedDiscordInteraction,
} from "./interactions.js";
import { extractDiscordPairingCode, splitDiscordText } from "./markdown.js";
import {
  downloadDiscordInboundAttachments,
  sendDiscordOutboundMedia,
} from "./media.js";
import { DiscordRuntimeStatusController } from "./runtime-status.js";
import {
  DISCORD_API_ORIGIN,
  DISCORD_CAPABILITIES,
  DISCORD_CHANNEL_TYPE_DM,
  DISCORD_ERR_CANNOT_DM_USER,
  DISCORD_MAX_QUOTE_CACHE_ENTRIES,
  DISCORD_MAX_TEXT_CHARS,
  DiscordAmbiguousDeliveryError,
  DiscordApiError,
  DiscordIntentConflictError,
  DiscordPreSendAirgapError,
  DiscordPreSendRateLimitError,
  DiscordRequestAbortedError,
  discordSnowflakeToTimestampMs,
  extractDiscordBotIdFromToken,
  formatDiscordDisplayName,
  hasDiscordInboundMedia,
  isValidDiscordBotToken,
  redactDiscordToken,
  type DiscordActionRowComponent,
  type DiscordInteraction,
  type DiscordMessage,
} from "./protocol.js";
import {
  openDiscordDmChannel,
  postDiscordChannelMessage,
  postDiscordTyping,
} from "./rest.js";

export interface DiscordAdapterOptions {
  readonly bindingId: string;
  readonly botToken: string;
  readonly botId?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: DiscordWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  /** Test-only overrides for local mock Discord REST/Gateway/CDN servers. */
  readonly baseOriginOverride?: string;
  readonly allowedGatewayOriginOverride?: string;
  readonly allowedCdnOriginOverride?: string;
  readonly maxInlineRateLimitWaitMs?: number;
  readonly invalidSessionDelayMs?: number;
  readonly helloTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly deferredInteractionRetryDelayMs?: number;
  readonly deferredInteractionMaxRetries?: number;
  readonly interactionAckDeadlineMs?: number;
  readonly maxPendingInteractions?: number;
  readonly nowMs?: () => number;
  readonly inboundMaxRetries?: number;
  readonly inboundRetryBaseDelayMs?: number;
  readonly inboundRetryMaxDelayMs?: number;
  readonly recoveryRetryBaseDelayMs?: number;
  readonly recoveryRetryMaxDelayMs?: number;
  readonly maxRecoveryTransientRetries?: number;
}

const DEFAULT_INBOUND_MAX_RETRIES = 6;
const DEFAULT_INBOUND_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_INBOUND_RETRY_MAX_DELAY_MS = 10_000;
const MAX_INBOUND_QUEUE_SIZE = 200;
const MAX_COMPLETED_INBOUND_IDS = 500;
const DEFAULT_MAX_PENDING_INTERACTIONS = 32;
const MAX_IN_FLIGHT_OVERFLOW_REPLIES = 8;

interface QueuedDiscordInboundMessage {
  readonly msg: DiscordMessage;
  readonly externalId: string;
}

interface PendingDiscordInteractionEntry {
  readonly prepared: PreparedDiscordInteraction;
  readonly ackPromise: Promise<boolean>;
}

/**
 * Pure-outbound Discord Gateway v10 WebSocket + REST adapter for LingerX Another Me.
 * Enforces DM-only + single-owner write-once pairing, URL & code-fence aware 2000-char
 * chunking, CDN-allowlisted bidirectional media, and ActionRow/Button decision cards.
 */
export class DiscordBotAdapter implements ChannelAdapter {
  readonly provider = "discord" as const;
  readonly capabilities = DISCORD_CAPABILITIES;

  readonly #bindingId: string;
  readonly #botToken: string;
  readonly #baseOrigin: string;
  readonly #allowedOrigin: string | undefined;
  readonly #allowedGatewayOrigin: string | undefined;
  readonly #allowedCdnOrigin: string | undefined;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #webSocketFactory: DiscordWebSocketFactory | undefined;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  readonly #maxInlineRateLimitWaitMs: number | undefined;
  readonly #invalidSessionDelayMs: number | undefined;
  readonly #helloTimeoutMs: number | undefined;
  readonly #readyTimeoutMs: number | undefined;
  readonly #maxPendingInteractions: number;
  readonly #inboundMaxRetries: number;
  readonly #inboundRetryBaseDelayMs: number;
  readonly #inboundRetryMaxDelayMs: number;
  readonly #cards: DiscordCardInteractionController;
  readonly #runtime: DiscordRuntimeStatusController;

  #botId: string;
  #remoteUserId: string | undefined;
  #dmChannelId: string | undefined;
  #dmChannelOwnerId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #verifyBindingActive:
    | ((signal?: AbortSignal) => Promise<boolean>)
    | undefined;

  readonly #quoteCache = new Map<string, string>();
  readonly #inboundQueue: QueuedDiscordInboundMessage[] = [];
  readonly #queuedInboundExternalIds = new Set<string>();
  readonly #completedInboundExternalIds = new Set<string>();
  readonly #inFlightInteractions = new Set<Promise<unknown>>();
  readonly #inFlightOverflowReplies = new Set<Promise<unknown>>();
  readonly #interactionPendingQueue: PendingDiscordInteractionEntry[] = [];
  #inboundWorkerPromise: Promise<void> | undefined;
  #interactionWorkerPromise: Promise<void> | undefined;
  #interactionInProgress = false;
  #dmChannelPromise: Promise<string> | undefined;

  constructor(options: DiscordAdapterOptions) {
    const token = options.botToken.trim();
    if (!isValidDiscordBotToken(token)) {
      throw new Error("Invalid Discord bot token");
    }
    this.#bindingId = options.bindingId;
    this.#botToken = token;
    this.#botId = options.botId?.trim() || extractDiscordBotIdFromToken(token);
    this.#baseOrigin = options.baseOriginOverride || DISCORD_API_ORIGIN;
    this.#allowedOrigin = options.baseOriginOverride
      ? new URL(options.baseOriginOverride).origin
      : undefined;
    this.#allowedGatewayOrigin = options.allowedGatewayOriginOverride;
    this.#allowedCdnOrigin = options.allowedCdnOriginOverride;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#webSocketFactory = options.webSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#maxInlineRateLimitWaitMs = options.maxInlineRateLimitWaitMs;
    this.#invalidSessionDelayMs = options.invalidSessionDelayMs;
    this.#helloTimeoutMs = options.helloTimeoutMs;
    this.#readyTimeoutMs = options.readyTimeoutMs;
    this.#maxPendingInteractions = Math.max(
      1,
      Math.floor(
        options.maxPendingInteractions ?? DEFAULT_MAX_PENDING_INTERACTIONS,
      ),
    );
    this.#inboundMaxRetries = Math.max(
      0,
      options.inboundMaxRetries ?? DEFAULT_INBOUND_MAX_RETRIES,
    );
    this.#inboundRetryBaseDelayMs = Math.max(
      1,
      options.inboundRetryBaseDelayMs ?? DEFAULT_INBOUND_RETRY_BASE_DELAY_MS,
    );
    this.#inboundRetryMaxDelayMs = Math.max(
      this.#inboundRetryBaseDelayMs,
      options.inboundRetryMaxDelayMs ?? DEFAULT_INBOUND_RETRY_MAX_DELAY_MS,
    );

    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    const savedDmChannel = options.initialState?.dm_channel_id;
    if (
      this.#remoteUserId &&
      typeof savedDmChannel === "string" &&
      savedDmChannel.trim()
    ) {
      this.#dmChannelId = savedDmChannel.trim();
      this.#dmChannelOwnerId = this.#remoteUserId;
    }
    this.#runtime = new DiscordRuntimeStatusController({
      ...(options.initialCooldownUntilMs !== undefined
        ? { initialCooldownUntilMs: options.initialCooldownUntilMs }
        : {}),
      ...(options.recoveryRetryBaseDelayMs !== undefined
        ? { recoveryRetryBaseDelayMs: options.recoveryRetryBaseDelayMs }
        : {}),
      ...(options.recoveryRetryMaxDelayMs !== undefined
        ? { recoveryRetryMaxDelayMs: options.recoveryRetryMaxDelayMs }
        : {}),
      ...(options.maxRecoveryTransientRetries !== undefined
        ? { maxRecoveryTransientRetries: options.maxRecoveryTransientRetries }
        : {}),
      nowMs: this.#nowMs,
    });

    this.#hydrateQuotes(options.initialState?.quote_cache);
    this.#cards = new DiscordCardInteractionController({
      baseOrigin: this.#baseOrigin,
      ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
      botToken: this.#botToken,
      fetchImpl: this.#fetchImpl,
      sleepImpl: this.#sleepImpl,
      nowMs: this.#nowMs,
      ...(options.interactionAckDeadlineMs !== undefined
        ? { ackDeadlineMs: options.interactionAckDeadlineMs }
        : {}),
      deferredRetryDelayMs: options.deferredInteractionRetryDelayMs ?? 100,
      deferredMaxRetries: options.deferredInteractionMaxRetries ?? 15,
      ...(options.initialState ? { initialState: options.initialState } : {}),
      ...(options.initialPendingCard
        ? { initialPendingCard: options.initialPendingCard }
        : {}),
      getBotId: () => this.#botId,
      getRemoteUserId: () => this.#remoteUserId,
      onDmChannelObserved: (channelId) => {
        if (this.#remoteUserId) {
          this.#dmChannelId = channelId;
          this.#dmChannelOwnerId = this.#remoteUserId;
        }
      },
    });
  }

  #hydrateQuotes(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const messageId =
        typeof entry.messageId === "string" ? entry.messageId.trim() : "";
      if (id && messageId) {
        this.#rememberQuote(id, messageId);
      }
    }
  }

  syncAdapterCardState(
    adapterState: Record<string, unknown> | undefined,
  ): void {
    this.#cards.syncAdapterCardState(adapterState);
  }

  syncPendingCard(card: PendingCardState | undefined): void {
    this.#cards.syncPendingCard(card);
  }

  getPendingCardStatePatch(
    card: PendingCardState,
  ): Record<string, unknown> | undefined {
    return this.#cards.getPendingCardStatePatch(card);
  }

  splitText(markdown: string): readonly string[] {
    return splitDiscordText(markdown, DISCORD_MAX_TEXT_CHARS);
  }

  splitPlainText(text: string): readonly string[] {
    return splitDiscordText(text, DISCORD_MAX_TEXT_CHARS);
  }

  canSend(): SendPreflight {
    const runtimeBlocked = this.#runtime.preflight();
    if (runtimeBlocked) {
      return runtimeBlocked;
    }
    if (!this.#remoteUserId) {
      return {
        ok: false,
        errorCode: "DISCORD_NOT_PAIRED",
      };
    }
    return { ok: true };
  }

  getRateLimitGeneration(): number {
    return this.#runtime.rateLimitGeneration;
  }

  syncRateLimitUntil(cooldownUntilMs: number): void {
    this.#runtime.syncRateLimitCooldown(cooldownUntilMs);
  }

  getConnectionGeneration(): number {
    return this.#runtime.connectionGeneration;
  }

  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    const cleanExt = externalId.trim();
    const cleanMsg = teamHubMessageId.trim();
    if (!cleanExt || !cleanMsg) return undefined;
    if (!this.#rememberQuote(cleanExt, cleanMsg)) return undefined;
    return { quote_cache: this.#quoteCacheSnapshot() };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    const runController = new AbortController();
    const abortRun = () => {
      this.#runtime.invalidateConnection();
      if (!runController.signal.aborted) {
        runController.abort();
      }
    };
    const offAirgap = onNodeAirgapChange((blocking) => {
      if (blocking) abortRun();
    });
    if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) {
      abortRun();
    } else {
      ctx.signal.addEventListener("abort", abortRun, { once: true });
    }
    this.#runSignal = runController.signal;
    this.#verifyBindingActive = ctx.verifyBindingActive;
    const gateway = new DiscordGatewayClient({
      bindingId: this.#bindingId,
      botToken: this.#botToken,
      baseOrigin: this.#baseOrigin,
      ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
      ...(this.#allowedGatewayOrigin
        ? { allowedGatewayOrigin: this.#allowedGatewayOrigin }
        : {}),
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      ...(this.#webSocketFactory
        ? { webSocketFactory: this.#webSocketFactory }
        : {}),
      sleepImpl: this.#sleepImpl,
      randomImpl: this.#randomImpl,
      nowMs: this.#nowMs,
      ...(this.#invalidSessionDelayMs !== undefined
        ? { invalidSessionDelayMs: this.#invalidSessionDelayMs }
        : {}),
      ...(this.#helloTimeoutMs !== undefined
        ? { helloTimeoutMs: this.#helloTimeoutMs }
        : {}),
      ...(this.#readyTimeoutMs !== undefined
        ? { readyTimeoutMs: this.#readyTimeoutMs }
        : {}),
    });

    try {
      await gateway.run(runController.signal, {
        onReady: async ({ botUserId }) => {
          if (botUserId) this.#botId = botUserId;
          await this.#runtime.handleReady(ctx, runController.signal);
        },
        onDisconnect: () => {
          this.#runtime.invalidateConnection();
        },
        onDispatch: (eventType, data) => {
          if (eventType === "MESSAGE_CREATE" && isRecord(data)) {
            const msg = data as unknown as DiscordMessage;
            this.#enqueueInboundMessage(msg, ctx, runController.signal);
          } else if (eventType === "INTERACTION_CREATE" && isRecord(data)) {
            const ix = data as unknown as DiscordInteraction;
            this.#dispatchInteraction(ix, ctx, runController.signal);
          }
        },
        onFatalError: async ({ errorCode, runtimeStatus, diagnostic }) => {
          this.#logger.log("warn", "channels.discord_gateway_fatal", {
            binding_id: this.#bindingId,
            error_code: errorCode,
            diagnostic,
          });
          await this.#runtime.handleFatalError(ctx, {
            errorCode,
            runtimeStatus,
          });
        },
        onTransientError: async ({
          errorCode,
          runtimeStatus,
          cooldownUntil,
        }) => {
          await this.#runtime.handleTransientError(ctx, runController.signal, {
            errorCode,
            runtimeStatus,
            ...(cooldownUntil ? { cooldownUntil } : {}),
          });
        },
      });
    } finally {
      offAirgap();
      ctx.signal.removeEventListener("abort", abortRun);
      abortRun();
      this.#inboundQueue.length = 0;
      this.#queuedInboundExternalIds.clear();
      this.#interactionPendingQueue.length = 0;
      await Promise.allSettled([
        this.#inboundWorkerPromise ?? Promise.resolve(),
        this.#interactionWorkerPromise ?? Promise.resolve(),
        this.#runtime.waitForPendingRecovery(),
        ...this.#inFlightInteractions,
        ...this.#inFlightOverflowReplies,
      ]);
      this.#interactionInProgress = false;
      if (this.#runSignal === runController.signal) {
        this.#runSignal = undefined;
      }
      if (this.#verifyBindingActive === ctx.verifyBindingActive) {
        this.#verifyBindingActive = undefined;
      }
    }
  }

  #dispatchInteraction(
    ix: DiscordInteraction,
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): void {
    // Synchronously validate DM-only, exact owner, and liveness, enforce a
    // strict bounded pending interaction cap, then fire an independent
    // DEFERRED_UPDATE ACK outside the serial worker while preserving arrival order.
    const prepared = this.#cards.prepareInteraction(ix, ctx, runSignal);
    if (!prepared) return;
    const pendingCount =
      this.#interactionPendingQueue.length +
      (this.#interactionInProgress ? 1 : 0);
    if (pendingCount >= this.#maxPendingInteractions) {
      this.#logger.log("warn", "channels.discord_interaction_queue_full", {
        binding_id: this.#bindingId,
        interaction_id: prepared.ix.id,
        pending_count: pendingCount,
        max_pending: this.#maxPendingInteractions,
      });
      if (this.#inFlightOverflowReplies.size < MAX_IN_FLIGHT_OVERFLOW_REPLIES) {
        const busyPromise = this.#cards
          .replyInteractionBusy(prepared, runSignal)
          .catch(() => undefined);
        this.#inFlightOverflowReplies.add(busyPromise);
        void busyPromise.finally(() => {
          this.#inFlightOverflowReplies.delete(busyPromise);
        });
      }
      return;
    }
    const ackPromise = this.#cards
      .ackInteractionDeferred(prepared, runSignal)
      .catch(() => false);
    this.#inFlightInteractions.add(ackPromise);
    void ackPromise.finally(() => {
      this.#inFlightInteractions.delete(ackPromise);
    });
    this.#interactionPendingQueue.push({ prepared, ackPromise });
    this.#ensureInteractionWorkerRunning(ctx, runSignal);
  }

  #ensureInteractionWorkerRunning(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): void {
    if (this.#interactionWorkerPromise) return;
    this.#interactionWorkerPromise = this.#drainInteractionQueue(ctx, runSignal)
      .catch((err) => {
        if (
          !runSignal.aborted &&
          !ctx.signal.aborted &&
          !(err instanceof AirgapBlockedError)
        ) {
          this.#logger.log("warn", "channels.discord_interaction_failed", {
            binding_id: this.#bindingId,
            error: redactDiscordToken(String(err), this.#botToken),
          });
        }
      })
      .finally(() => {
        this.#interactionInProgress = false;
        this.#interactionWorkerPromise = undefined;
        if (
          this.#interactionPendingQueue.length > 0 &&
          !runSignal.aborted &&
          !ctx.signal.aborted &&
          !isNodeAirgapBlockingOutbound()
        ) {
          this.#ensureInteractionWorkerRunning(ctx, runSignal);
        }
      });
  }

  async #drainInteractionQueue(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): Promise<void> {
    while (
      this.#interactionPendingQueue.length > 0 &&
      !runSignal.aborted &&
      !ctx.signal.aborted &&
      !isNodeAirgapBlockingOutbound()
    ) {
      const next = this.#interactionPendingQueue.shift()!;
      this.#interactionInProgress = true;
      try {
        const acked = await next.ackPromise;
        if (
          !acked ||
          runSignal.aborted ||
          ctx.signal.aborted ||
          isNodeAirgapBlockingOutbound()
        ) {
          continue;
        }
        await this.#cards.processAckedInteraction(
          next.prepared,
          ctx,
          runSignal,
        );
      } catch (err) {
        if (
          !runSignal.aborted &&
          !ctx.signal.aborted &&
          !(err instanceof AirgapBlockedError)
        ) {
          this.#logger.log("warn", "channels.discord_interaction_failed", {
            binding_id: this.#bindingId,
            error: redactDiscordToken(String(err), this.#botToken),
          });
        }
      } finally {
        this.#interactionInProgress = false;
      }
    }
  }

  #resolveSignal(callSignal?: AbortSignal): AbortSignal | undefined {
    if (callSignal && this.#runSignal && callSignal !== this.#runSignal) {
      return AbortSignal.any([callSignal, this.#runSignal]);
    }
    return callSignal ?? this.#runSignal;
  }

  #preflightSend(
    signal?: AbortSignal,
  ): Extract<SendOutcome, { readonly ok: false }> | undefined {
    if (isNodeAirgapBlockingOutbound()) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "CHANNEL_ABORTED",
      };
    }
    const preflight = this.canSend();
    if (!preflight.ok) {
      return { ...preflight, retryable: false, confirmedNotSent: true };
    }
    return undefined;
  }

  #scopedMessageId(channelId: string, messageId: string): string {
    return this.#botId
      ? `${this.#botId}:${channelId}:${messageId}`
      : `${channelId}:${messageId}`;
  }

  #resolveBeforeAttempt(
    callBeforeAttempt?: OutboundBeforeAttemptCheck,
  ): OutboundBeforeAttemptCheck | undefined {
    const adapterCheck = this.#verifyBindingActive;
    if (callBeforeAttempt) {
      return callBeforeAttempt;
    }
    return adapterCheck;
  }

  async #ensureDmChannelId(
    signal?: AbortSignal,
    beforeAttempt?: OutboundBeforeAttemptCheck,
  ): Promise<{
    readonly channelId: string;
    readonly changed: boolean;
  }> {
    const owner = this.#remoteUserId;
    if (!owner) {
      throw new Error("Discord channel has no paired owner user");
    }
    if (this.#dmChannelId && this.#dmChannelOwnerId === owner) {
      return { channelId: this.#dmChannelId, changed: false };
    }
    if (!this.#dmChannelPromise) {
      this.#dmChannelPromise = openDiscordDmChannel({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        recipientUserId: owner,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
        sleepImpl: this.#sleepImpl,
        ...(this.#maxInlineRateLimitWaitMs !== undefined
          ? { maxInlineRateLimitWaitMs: this.#maxInlineRateLimitWaitMs }
          : {}),
        ...(beforeAttempt ? { beforeAttempt } : {}),
        getActiveCooldownUntilMs: () => this.#runtime.activeCooldownUntilMs(),
      }).finally(() => {
        this.#dmChannelPromise = undefined;
      });
    }
    const channelId = await this.#dmChannelPromise;
    this.#dmChannelId = channelId;
    this.#dmChannelOwnerId = owner;
    return { channelId, changed: true };
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const signal = this.#resolveSignal(message.signal);
    const beforeAttempt = this.#resolveBeforeAttempt(message.beforeAttempt);
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    const chunks =
      message.text.length > DISCORD_MAX_TEXT_CHARS
        ? splitDiscordText(message.text, DISCORD_MAX_TEXT_CHARS)
        : [message.text];

    let patch: Record<string, unknown> | undefined;
    let sentMessageId: string | undefined;
    let sentAtMs: number | undefined;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunkBlocked = this.#preflightSend(signal);
      if (chunkBlocked) {
        return i > 0
          ? { ...chunkBlocked, confirmedNotSent: false }
          : chunkBlocked;
      }
      const outcome = await this.#sendTextChunk(
        chunks[i]!,
        message.roomSeq,
        message.teamHubMessageId,
        undefined,
        signal,
        beforeAttempt,
        message.beforePhysicalSend,
        i === 0 ? message.disarmPhysicalSend : undefined,
      );
      if (!outcome.ok) {
        return i > 0 ? { ...outcome, confirmedNotSent: false } : outcome;
      }
      if (outcome.adapterStatePatch) {
        patch = { ...patch, ...outcome.adapterStatePatch };
      }
      if (typeof outcome.sentMessageId === "string") {
        sentMessageId = outcome.sentMessageId;
      }
      if (outcome.sentAtMs !== undefined) {
        sentAtMs = outcome.sentAtMs;
      }
    }
    return {
      ok: true,
      ...(patch ? { adapterStatePatch: patch } : {}),
      ...(sentMessageId !== undefined ? { sentMessageId } : {}),
      ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    };
  }

  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    const signal = this.#resolveSignal(card.signal);
    const beforeAttempt = this.#resolveBeforeAttempt(card.beforeAttempt);
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    const chunks =
      card.text.length > DISCORD_MAX_TEXT_CHARS
        ? splitDiscordText(card.text, DISCORD_MAX_TEXT_CHARS)
        : [card.text];
    const components = buildDiscordCardComponents(card.state);
    const savedProgress = this.#cards.getSentChunkProgress(card.state);
    const startIdx = Math.min(Math.max(0, savedProgress), chunks.length - 1);

    let patch: Record<string, unknown> | undefined;
    let sentMessageId: string | undefined;
    let sentAtMs: number | undefined;

    for (let i = startIdx; i < chunks.length; i += 1) {
      const chunkBlocked = this.#preflightSend(signal);
      if (chunkBlocked) {
        return i > 0
          ? { ...chunkBlocked, confirmedNotSent: false }
          : chunkBlocked;
      }
      const isLast = i === chunks.length - 1;
      const outcome = await this.#sendTextChunk(
        chunks[i]!,
        card.roomSeq,
        card.teamHubMessageId,
        isLast ? components : undefined,
        signal,
        beforeAttempt,
        card.beforePhysicalSend,
        i === 0 ? card.disarmPhysicalSend : undefined,
      );
      if (!outcome.ok) {
        if (i > 0) this.#cards.recordSentChunkProgress(card.state, i);
        return i > 0 ? { ...outcome, confirmedNotSent: false } : outcome;
      }
      if (outcome.adapterStatePatch) {
        patch = { ...patch, ...outcome.adapterStatePatch };
      }
      if (!isLast) {
        this.#cards.recordSentChunkProgress(card.state, i + 1);
      } else {
        this.#cards.clearSentChunkProgress(card.state);
        if (outcome.sentAtMs !== undefined) sentAtMs = outcome.sentAtMs;
        const messageId =
          typeof outcome.sentMessageId === "string"
            ? outcome.sentMessageId
            : undefined;
        sentMessageId = messageId;
        const sentRef = this.#cards.recordSentCard(
          card.state,
          messageId,
          Boolean(card.deferActivation),
        );
        patch = { ...patch, active_card_ref: sentRef };
      }
    }
    return {
      ok: true,
      ...(patch ? { adapterStatePatch: patch } : {}),
      ...(sentMessageId !== undefined ? { sentMessageId } : {}),
      ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    };
  }

  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const signal = this.#resolveSignal(media.signal);
    const beforeAttempt = this.#resolveBeforeAttempt(media.beforeAttempt);
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    const capturedRateLimitGen = this.#runtime.rateLimitGeneration;
    let enteredNonIdempotentPost = false;
    try {
      const dm = await this.#ensureDmChannelId(signal, beforeAttempt);
      const afterDmBlocked = this.#preflightSend(signal);
      if (afterDmBlocked) return afterDmBlocked;
      enteredNonIdempotentPost = true;
      const sent = await sendDiscordOutboundMedia({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        channelId: dm.channelId,
        media,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
        ...(beforeAttempt ? { beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
        getActiveCooldownUntilMs: () => this.#runtime.activeCooldownUntilMs(),
      });
      const sentMessageId = typeof sent?.id === "string" ? sent.id.trim() : "";
      if (!sentMessageId) {
        throw new DiscordAmbiguousDeliveryError(
          "Discord media upload 2xx response omitted message id",
        );
      }
      this.#runtime.clearCooldownIfUnchanged(capturedRateLimitGen);
      const quotePatch = media.teamHubMessageId
        ? this.recordInboundMessageId(
            this.#scopedMessageId(dm.channelId, sentMessageId),
            media.teamHubMessageId,
          )
        : undefined;
      const patch =
        dm.changed || quotePatch
          ? {
              ...(dm.changed ? { dm_channel_id: dm.channelId } : {}),
              ...quotePatch,
            }
          : undefined;
      return {
        ok: true,
        sentMessageId,
        ...(patch ? { adapterStatePatch: patch } : {}),
      };
    } catch (err) {
      return this.#mapSendError(
        err,
        media.roomSeq,
        "channels.discord_media_send_failed",
        signal,
        enteredNonIdempotentPost,
      );
    }
  }

  async setTyping(active: boolean, callSignal?: AbortSignal): Promise<void> {
    const signal = this.#resolveSignal(callSignal);
    if (
      !active ||
      !this.#dmChannelId ||
      this.#runtime.hasFatalError ||
      this.#runtime.preflight() !== undefined ||
      signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    try {
      await postDiscordTyping({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        channelId: this.#dmChannelId,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Typing indicator is best-effort.
    }
  }

  async #sendTextChunk(
    content: string,
    roomSeq: number,
    teamHubMessageId: string | undefined,
    components?: readonly DiscordActionRowComponent[],
    signal?: AbortSignal,
    beforeAttempt?: OutboundBeforeAttemptCheck,
    beforePhysicalSend?: OutboundBeforePhysicalSendHook,
    disarmPhysicalSend?: OutboundDisarmPhysicalSendHook,
  ): Promise<SendOutcome> {
    const preBlocked = this.#preflightSend(signal);
    if (preBlocked) return preBlocked;
    const capturedRateLimitGen = this.#runtime.rateLimitGeneration;
    let enteredNonIdempotentPost = false;
    try {
      const dm = await this.#ensureDmChannelId(signal, beforeAttempt);
      const afterDmBlocked = this.#preflightSend(signal);
      if (afterDmBlocked) return afterDmBlocked;
      enteredNonIdempotentPost = true;
      const sent = await postDiscordChannelMessage({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        channelId: dm.channelId,
        content,
        ...(components ? { components } : {}),
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
        sleepImpl: this.#sleepImpl,
        ...(this.#maxInlineRateLimitWaitMs !== undefined
          ? { maxInlineRateLimitWaitMs: this.#maxInlineRateLimitWaitMs }
          : {}),
        ...(beforeAttempt ? { beforeAttempt } : {}),
        ...(beforePhysicalSend ? { beforePhysicalSend } : {}),
        ...(disarmPhysicalSend ? { disarmPhysicalSend } : {}),
        getActiveCooldownUntilMs: () => this.#runtime.activeCooldownUntilMs(),
      });
      const sentMessageId = typeof sent?.id === "string" ? sent.id.trim() : "";
      if (!sentMessageId) {
        throw new DiscordAmbiguousDeliveryError(
          "Discord /channels/.../messages 2xx response omitted message id",
        );
      }
      this.#runtime.clearCooldownIfUnchanged(capturedRateLimitGen);
      const parsedTs = sent.timestamp ? Date.parse(sent.timestamp) : NaN;
      const sentAtMs =
        Number.isFinite(parsedTs) && parsedTs > 0
          ? parsedTs
          : discordSnowflakeToTimestampMs(sentMessageId);
      const quotePatch = teamHubMessageId
        ? this.recordInboundMessageId(
            this.#scopedMessageId(dm.channelId, sentMessageId),
            teamHubMessageId,
          )
        : undefined;
      const patch =
        dm.changed || quotePatch
          ? {
              ...(dm.changed ? { dm_channel_id: dm.channelId } : {}),
              ...quotePatch,
            }
          : undefined;
      return {
        ok: true,
        sentMessageId,
        ...(sentAtMs !== undefined ? { sentAtMs } : {}),
        ...(patch ? { adapterStatePatch: patch } : {}),
      };
    } catch (err) {
      return this.#mapSendError(
        err,
        roomSeq,
        "channels.discord_send_failed",
        signal,
        enteredNonIdempotentPost,
      );
    }
  }

  #mapSendError(
    err: unknown,
    roomSeq: number,
    logEvent: string,
    signal?: AbortSignal,
    nonIdempotentPost = false,
  ): SendOutcome {
    // Non-idempotent 2xx body-read / size-limit / parse / missing-id failures
    // MUST classify as ambiguousDelivery even if airgap or abort fired after 2xx.
    if (err instanceof DiscordAmbiguousDeliveryError) {
      this.#logger.log("warn", logEvent, {
        binding_id: this.#bindingId,
        room_seq: roomSeq,
        error: redactDiscordToken(String(err), this.#botToken),
      });
      return {
        ok: false,
        retryable: false,
        permanentRejection: false,
        confirmedNotSent: false,
        ambiguousDelivery: true,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
        runtimeStatus: "error",
      };
    }
    if (err instanceof DiscordIntentConflictError) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: false,
        intentCasConflict: true,
        errorCode: "CHANNEL_ABORTED",
      };
    }
    if (err instanceof DiscordPreSendAirgapError) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    }
    if (err instanceof DiscordPreSendRateLimitError) {
      const remainingMs = Math.max(err.cooldownUntilMs - this.#nowMs(), 1);
      const retrySec = Math.max(Math.ceil(remainingMs / 1000), 1);
      return {
        ok: false,
        retryable: false,
        permanentRejection: false,
        confirmedNotSent: true,
        errorCode: "DISCORD_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: retrySec,
        cooldownUntil: new Date(err.cooldownUntilMs).toISOString(),
      };
    }
    if (err instanceof AirgapBlockedError || isNodeAirgapBlockingOutbound()) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: false,
        errorCode: "AIRGAP_BLOCKED",
      };
    }
    if (err instanceof DiscordRequestAbortedError) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: err.confirmedNotSent,
        errorCode: "CHANNEL_ABORTED",
      };
    }
    if (signal?.aborted) {
      const confirmedNotSentByApi =
        err instanceof DiscordApiError &&
        err.httpStatus >= 400 &&
        err.httpStatus < 500 &&
        err.httpStatus !== 408;
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: confirmedNotSentByApi,
        errorCode: "CHANNEL_ABORTED",
      };
    }
    if (err instanceof DiscordApiError) {
      if (err.httpStatus === 401) {
        this.#runtime.setFatalError("DISCORD_UNAUTHORIZED", "auth_expired");
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          confirmedNotSent: true,
          errorCode: "DISCORD_UNAUTHORIZED",
          runtimeStatus: "auth_expired",
        };
      }
      if (err.httpStatus === 429) {
        const retrySec = Math.max(Math.ceil(err.retryAfterSec ?? 15), 1);
        this.#runtime.recordRateLimitCooldown(this.#nowMs() + retrySec * 1000);
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          confirmedNotSent: true,
          errorCode: "DISCORD_RATE_LIMITED",
          runtimeStatus: "cooldown",
          cooldownSec: retrySec,
          cooldownUntil: new Date(this.#runtime.cooldownUntilMs).toISOString(),
        };
      }
      if (
        err.httpStatus === 403 ||
        err.discordCode === DISCORD_ERR_CANNOT_DM_USER
      ) {
        return {
          ok: false,
          retryable: false,
          permanentRejection: true,
          confirmedNotSent: true,
          errorCode: "DISCORD_DM_BLOCKED",
          runtimeStatus: "error",
        };
      }
      if (
        err.httpStatus >= 400 &&
        err.httpStatus < 500 &&
        err.httpStatus !== 408
      ) {
        return {
          ok: false,
          retryable: false,
          permanentRejection: true,
          confirmedNotSent: true,
          errorCode: "DISCORD_SEND_REJECTED",
        };
      }
    }
    this.#logger.log("warn", logEvent, {
      binding_id: this.#bindingId,
      room_seq: roomSeq,
      error: redactDiscordToken(String(err), this.#botToken),
    });
    if (nonIdempotentPost) {
      return {
        ok: false,
        retryable: false,
        permanentRejection: false,
        confirmedNotSent: false,
        ambiguousDelivery: true,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
        runtimeStatus: "error",
      };
    }
    return {
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      errorCode: "DISCORD_NETWORK_ERROR",
    };
  }

  #enqueueInboundMessage(
    msg: DiscordMessage,
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): void {
    if (
      runSignal.aborted ||
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    // Permanently non-qualifying events (guild, bot, self, malformed) are
    // dropped immediately before ever entering the FIFO retry queue.
    if (typeof msg.guild_id === "string" && msg.guild_id.trim() !== "") return;
    if (msg.member !== undefined) return;
    if (
      msg.channel_type !== undefined &&
      msg.channel_type !== DISCORD_CHANNEL_TYPE_DM
    ) {
      return;
    }
    if (msg.webhook_id) return;
    const author = msg.author;
    const senderId = typeof author?.id === "string" ? author.id.trim() : "";
    if (!senderId || author?.bot === true || author?.system === true) return;
    if (this.#botId && senderId === this.#botId) return;
    if (
      this.#remoteUserId &&
      !constantTimeStringEqual(senderId, this.#remoteUserId)
    ) {
      return;
    }

    const channelId =
      typeof msg.channel_id === "string" ? msg.channel_id.trim() : "";
    const messageId = typeof msg.id === "string" ? msg.id.trim() : "";
    if (!channelId || !messageId) return;

    const externalId = this.#scopedMessageId(channelId, messageId);
    if (
      this.#completedInboundExternalIds.has(externalId) ||
      this.#queuedInboundExternalIds.has(externalId)
    ) {
      return;
    }
    if (this.#inboundQueue.length >= MAX_INBOUND_QUEUE_SIZE) {
      this.#logger.log("warn", "channels.discord_inbound_queue_full", {
        binding_id: this.#bindingId,
        external_id: externalId,
        queue_size: this.#inboundQueue.length,
      });
      return;
    }
    this.#queuedInboundExternalIds.add(externalId);
    this.#inboundQueue.push({ msg, externalId });
    this.#ensureInboundWorkerRunning(ctx, runSignal);
  }

  #ensureInboundWorkerRunning(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): void {
    if (this.#inboundWorkerPromise) return;
    this.#inboundWorkerPromise = this.#drainInboundQueue(ctx, runSignal)
      .catch((err) => {
        if (
          !runSignal.aborted &&
          !ctx.signal.aborted &&
          !(err instanceof AirgapBlockedError)
        ) {
          this.#logger.log("warn", "channels.discord_inbound_failed", {
            binding_id: this.#bindingId,
            error: redactDiscordToken(String(err), this.#botToken),
          });
        }
      })
      .finally(() => {
        this.#inboundWorkerPromise = undefined;
        if (
          this.#inboundQueue.length > 0 &&
          !runSignal.aborted &&
          !ctx.signal.aborted &&
          !isNodeAirgapBlockingOutbound()
        ) {
          this.#ensureInboundWorkerRunning(ctx, runSignal);
        }
      });
  }

  async #drainInboundQueue(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): Promise<void> {
    while (
      this.#inboundQueue.length > 0 &&
      !runSignal.aborted &&
      !ctx.signal.aborted &&
      !isNodeAirgapBlockingOutbound()
    ) {
      const next = this.#inboundQueue.shift()!;
      try {
        await this.#handleMessageWithRetry(
          next.msg,
          next.externalId,
          ctx,
          runSignal,
        );
      } finally {
        this.#queuedInboundExternalIds.delete(next.externalId);
      }
    }
  }

  #rememberCompletedInbound(externalId: string): void {
    this.#completedInboundExternalIds.delete(externalId);
    this.#completedInboundExternalIds.add(externalId);
    while (this.#completedInboundExternalIds.size > MAX_COMPLETED_INBOUND_IDS) {
      const oldest = this.#completedInboundExternalIds.values().next().value;
      if (oldest === undefined) break;
      this.#completedInboundExternalIds.delete(oldest);
    }
  }

  async #retryTransientInboundStep(
    externalId: string,
    runSignal: AbortSignal,
    ctx: AdapterRunContext,
    fn: () => Promise<void>,
  ): Promise<boolean> {
    for (let attempt = 0; attempt <= this.#inboundMaxRetries; attempt += 1) {
      if (
        runSignal.aborted ||
        ctx.signal.aborted ||
        isNodeAirgapBlockingOutbound()
      ) {
        return false;
      }
      try {
        await fn();
        return true;
      } catch (err) {
        if (
          runSignal.aborted ||
          ctx.signal.aborted ||
          err instanceof AirgapBlockedError ||
          isNodeAirgapBlockingOutbound()
        ) {
          return false;
        }
        if (attempt >= this.#inboundMaxRetries) {
          this.#logger.log("warn", "channels.discord_inbound_retry_exhausted", {
            binding_id: this.#bindingId,
            external_id: externalId,
            attempts: attempt + 1,
            error: redactDiscordToken(String(err), this.#botToken),
          });
          return false;
        }
        const delayMs = Math.min(
          this.#inboundRetryBaseDelayMs * 2 ** attempt,
          this.#inboundRetryMaxDelayMs,
        );
        this.#logger.log("warn", "channels.discord_inbound_retry_scheduled", {
          binding_id: this.#bindingId,
          external_id: externalId,
          attempt: attempt + 1,
          delay_ms: delayMs,
          error: redactDiscordToken(String(err), this.#botToken),
        });
        await this.#sleepImpl(delayMs, runSignal).catch(() => undefined);
      }
    }
    return false;
  }

  async #handleMessageWithRetry(
    msg: DiscordMessage,
    externalId: string,
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): Promise<void> {
    if (
      runSignal.aborted ||
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    const author = msg.author;
    const senderId = typeof author?.id === "string" ? author.id.trim() : "";
    const channelId =
      typeof msg.channel_id === "string" ? msg.channel_id.trim() : "";
    const messageId = typeof msg.id === "string" ? msg.id.trim() : "";
    if (!senderId || !channelId || !messageId) {
      this.#rememberCompletedInbound(externalId);
      return;
    }

    const hasMedia = hasDiscordInboundMedia(msg);
    const text = typeof msg.content === "string" ? msg.content.trim() : "";
    const isPlainTextMessage = !hasMedia && text.length > 0;

    // Unbound state: strictly accept only a 6-char pairing code from plain text.
    if (!this.#remoteUserId) {
      const code = isPlainTextMessage
        ? extractDiscordPairingCode(msg.content)
        : undefined;
      if (!code || !ctx.onClaimPairing) {
        this.#rememberCompletedInbound(externalId);
        return;
      }
      const onClaimPairing = ctx.onClaimPairing;
      let claimOutcome: Awaited<ReturnType<typeof onClaimPairing>> | undefined;
      const ok = await this.#retryTransientInboundStep(
        externalId,
        runSignal,
        ctx,
        async () => {
          claimOutcome = await onClaimPairing({
            senderExternalId: senderId,
            code,
            remoteDisplayName: formatDiscordDisplayName(author),
            adapterStatePatch: { dm_channel_id: channelId },
          });
        },
      );
      if (!ok) return;
      this.#rememberCompletedInbound(externalId);
      if (claimOutcome?.claimed) {
        this.#remoteUserId = claimOutcome.remoteUserId || senderId;
        this.#dmChannelId = channelId;
        this.#dmChannelOwnerId = this.#remoteUserId;
        const greetingSignal = this.#resolveSignal(runSignal);
        const verifyGreeting: OutboundBeforeAttemptCheck | undefined =
          ctx.verifyBindingActive
            ? (sig) => ctx.verifyBindingActive!(sig).catch(() => false)
            : undefined;
        if (!this.#preflightSend(greetingSignal)) {
          const authorized = verifyGreeting
            ? await verifyGreeting(greetingSignal)
            : true;
          if (authorized && !this.#preflightSend(greetingSignal)) {
            await this.#sendTextChunk(
              formatChannelPairedGreeting(),
              0,
              undefined,
              undefined,
              greetingSignal,
              verifyGreeting,
            ).catch(() => undefined);
          }
        }
      }
      return;
    }

    // Bound state: strictly enforce single-owner isolation with zero leak.
    if (!constantTimeStringEqual(senderId, this.#remoteUserId)) {
      return;
    }
    this.#dmChannelId = channelId;
    this.#dmChannelOwnerId = this.#remoteUserId;

    let contextMessageIds: string[] | undefined;
    let quotedText: string | undefined;
    const hasQuoteReference = Boolean(
      msg.message_reference || msg.referenced_message,
    );
    const refMsgId =
      msg.message_reference?.message_id?.trim() ||
      msg.referenced_message?.id?.trim();
    const refChannelId = msg.message_reference?.channel_id?.trim() || channelId;
    const replyToExternalId = refMsgId
      ? this.#scopedMessageId(refChannelId, refMsgId)
      : undefined;
    if (refMsgId) {
      const refScopedId = this.#scopedMessageId(refChannelId, refMsgId);
      const cachedTeamHubId =
        this.#quoteCache.get(refScopedId) ?? this.#quoteCache.get(refMsgId);
      if (cachedTeamHubId) {
        contextMessageIds = [cachedTeamHubId];
      }
      const refContent =
        msg.referenced_message?.content?.trim() ||
        msg.referenced_message?.attachments?.[0]?.filename?.trim();
      if (refContent) {
        quotedText = refContent;
      }
    }

    const parsedTs = msg.timestamp ? Date.parse(msg.timestamp) : NaN;
    const providerTimestampMs =
      Number.isFinite(parsedTs) && parsedTs > 0
        ? parsedTs
        : discordSnowflakeToTimestampMs(messageId);

    const downloadedByIndex = new Map<
      number,
      NonNullable<InboundChannelMessage["attachments"]>[number]
    >();
    const delivered = await this.#retryTransientInboundStep(
      externalId,
      runSignal,
      ctx,
      async () => {
        const attachments = await downloadDiscordInboundAttachments({
          bindingId: this.#bindingId,
          message: msg,
          logger: this.#logger,
          fetchImpl: this.#fetchImpl,
          abortSignal: runSignal,
          cachedByIndex: downloadedByIndex,
          ...(this.#allowedCdnOrigin
            ? { allowedCdnOrigin: this.#allowedCdnOrigin }
            : {}),
        });
        if (
          runSignal.aborted ||
          ctx.signal.aborted ||
          isNodeAirgapBlockingOutbound()
        ) {
          return;
        }
        if (!text && attachments.length === 0) {
          return;
        }
        const inboundPayload: InboundChannelMessage = {
          externalId,
          senderExternalId: senderId,
          text,
          hasMedia,
          allowTextDecisionReply: isPlainTextMessage,
          ...(hasQuoteReference ? { hasQuoteReference: true } : {}),
          ...(replyToExternalId ? { replyToExternalId } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(contextMessageIds ? { contextMessageIds } : {}),
          ...(quotedText ? { quotedText } : {}),
          receivedAtMs: providerTimestampMs ?? this.#nowMs(),
          ...(providerTimestampMs !== undefined ? { providerTimestampMs } : {}),
          adapterStatePatch: { dm_channel_id: channelId },
        };
        await ctx.onInbound(inboundPayload);
      },
    );
    if (delivered) {
      this.#rememberCompletedInbound(externalId);
    }
  }

  #rememberQuote(externalId: string, teamHubMessageId: string): boolean {
    if (this.#quoteCache.get(externalId) === teamHubMessageId) return false;
    this.#quoteCache.delete(externalId);
    this.#quoteCache.set(externalId, teamHubMessageId);
    while (this.#quoteCache.size > DISCORD_MAX_QUOTE_CACHE_ENTRIES) {
      const oldest = this.#quoteCache.keys().next().value;
      if (oldest === undefined) break;
      this.#quoteCache.delete(oldest);
    }
    return true;
  }

  #quoteCacheSnapshot(): Array<{
    readonly id: string;
    readonly messageId: string;
  }> {
    const out: Array<{ readonly id: string; readonly messageId: string }> = [];
    for (const [id, messageId] of this.#quoteCache) {
      out.push({ id, messageId });
    }
    return out;
  }
}
