import { isRecord, sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import {
  formatChannelPairedGreeting,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../../../airgap-runtime.js";
import type {
  AdapterRunContext,
  ChannelAdapter,
  OutboundChannelCard,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../../adapter.js";
import { buildDiscordCardComponents } from "./cards.js";
import {
  DiscordGatewayClient,
  type DiscordWebSocketFactory,
} from "./gateway.js";
import { DiscordCardInteractionController } from "./interactions.js";
import { extractDiscordPairingCode, splitDiscordText } from "./markdown.js";
import {
  downloadDiscordInboundAttachments,
  sendDiscordOutboundMedia,
} from "./media.js";
import {
  DISCORD_API_ORIGIN,
  DISCORD_CAPABILITIES,
  DISCORD_CHANNEL_TYPE_DM,
  DISCORD_ERR_CANNOT_DM_USER,
  DISCORD_MAX_QUOTE_CACHE_ENTRIES,
  DISCORD_MAX_TEXT_CHARS,
  DiscordApiError,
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
  readonly deferredInteractionRetryDelayMs?: number;
  readonly deferredInteractionMaxRetries?: number;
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
  readonly #maxInlineRateLimitWaitMs: number | undefined;
  readonly #invalidSessionDelayMs: number | undefined;
  readonly #cards: DiscordCardInteractionController;

  #botId: string;
  #remoteUserId: string | undefined;
  #dmChannelId: string | undefined;
  #dmChannelOwnerId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #cooldownUntilMs: number;
  #fatalErrorCode: string | undefined;
  #fatalRuntimeStatus: "auth_expired" | "error" | undefined;

  readonly #quoteCache = new Map<string, string>();
  #messageQueue: Promise<void> = Promise.resolve();
  #interactionQueue: Promise<void> = Promise.resolve();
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
    this.#maxInlineRateLimitWaitMs = options.maxInlineRateLimitWaitMs;
    this.#invalidSessionDelayMs = options.invalidSessionDelayMs;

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
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;

    this.#hydrateQuotes(options.initialState?.quote_cache);
    this.#cards = new DiscordCardInteractionController({
      baseOrigin: this.#baseOrigin,
      ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
      botToken: this.#botToken,
      fetchImpl: this.#fetchImpl,
      sleepImpl: this.#sleepImpl,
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
    if (this.#fatalErrorCode && this.#fatalRuntimeStatus) {
      return {
        ok: false,
        errorCode: this.#fatalErrorCode,
        runtimeStatus: this.#fatalRuntimeStatus,
      };
    }
    const remainingCooldown = this.#cooldownUntilMs - Date.now();
    if (remainingCooldown > 0) {
      return {
        ok: false,
        errorCode: "DISCORD_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil(remainingCooldown / 1000),
      };
    }
    if (!this.#remoteUserId) {
      return {
        ok: false,
        errorCode: "DISCORD_NOT_PAIRED",
      };
    }
    return { ok: true };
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
    this.#runSignal = ctx.signal;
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
      ...(this.#invalidSessionDelayMs !== undefined
        ? { invalidSessionDelayMs: this.#invalidSessionDelayMs }
        : {}),
    });

    try {
      await gateway.run(ctx.signal, {
        onReady: async ({ botUserId }) => {
          if (botUserId) this.#botId = botUserId;
          this.#fatalErrorCode = undefined;
          this.#fatalRuntimeStatus = undefined;
          await ctx.onStatus({
            runtimeStatus: "connected",
            errorCode: null,
            cooldownUntil: null,
          });
        },
        onDispatch: (eventType, data) => {
          if (eventType === "MESSAGE_CREATE" && isRecord(data)) {
            const msg = data as unknown as DiscordMessage;
            this.#messageQueue = this.#messageQueue
              .then(() => this.#handleMessage(msg, ctx))
              .catch((err) => {
                if (
                  !ctx.signal.aborted &&
                  !(err instanceof AirgapBlockedError)
                ) {
                  this.#logger.log("warn", "channels.discord_inbound_failed", {
                    binding_id: this.#bindingId,
                    error: redactDiscordToken(String(err), this.#botToken),
                  });
                }
              });
          } else if (eventType === "INTERACTION_CREATE" && isRecord(data)) {
            const ix = data as unknown as DiscordInteraction;
            this.#interactionQueue = this.#interactionQueue
              .then(() => this.#cards.handleInteraction(ix, ctx))
              .catch((err) => {
                if (
                  !ctx.signal.aborted &&
                  !(err instanceof AirgapBlockedError)
                ) {
                  this.#logger.log(
                    "warn",
                    "channels.discord_interaction_failed",
                    {
                      binding_id: this.#bindingId,
                      error: redactDiscordToken(String(err), this.#botToken),
                    },
                  );
                }
              });
          }
        },
        onFatalError: async ({ errorCode, runtimeStatus, diagnostic }) => {
          this.#fatalErrorCode = errorCode;
          this.#fatalRuntimeStatus = runtimeStatus;
          this.#logger.log("warn", "channels.discord_gateway_fatal", {
            binding_id: this.#bindingId,
            error_code: errorCode,
            diagnostic,
          });
          await ctx.onStatus({ runtimeStatus, errorCode });
        },
        onTransientError: async ({
          errorCode,
          runtimeStatus,
          cooldownUntil,
        }) => {
          if (cooldownUntil) {
            const parsed = Date.parse(cooldownUntil);
            if (Number.isFinite(parsed)) this.#cooldownUntilMs = parsed;
          }
          await ctx.onStatus({
            runtimeStatus,
            errorCode,
            ...(cooldownUntil ? { cooldownUntil } : {}),
          });
        },
      });
    } finally {
      await Promise.allSettled([this.#messageQueue, this.#interactionQueue]);
      if (this.#runSignal === ctx.signal) {
        this.#runSignal = undefined;
      }
    }
  }

  #resolveSignal(callSignal?: AbortSignal): AbortSignal | undefined {
    if (callSignal && this.#runSignal && callSignal !== this.#runSignal) {
      return AbortSignal.any([callSignal, this.#runSignal]);
    }
    return callSignal ?? this.#runSignal;
  }

  #preflightSend(signal?: AbortSignal): SendOutcome | undefined {
    if (isNodeAirgapBlockingOutbound()) {
      return { ok: false, retryable: false, errorCode: "AIRGAP_BLOCKED" };
    }
    if (signal?.aborted) {
      return { ok: false, retryable: false, errorCode: "CHANNEL_ABORTED" };
    }
    const preflight = this.canSend();
    if (!preflight.ok) {
      return { ...preflight, retryable: false };
    }
    return undefined;
  }

  #scopedMessageId(channelId: string, messageId: string): string {
    return this.#botId
      ? `${this.#botId}:${channelId}:${messageId}`
      : `${channelId}:${messageId}`;
  }

  async #ensureDmChannelId(signal?: AbortSignal): Promise<{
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
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    const chunks =
      message.text.length > DISCORD_MAX_TEXT_CHARS
        ? splitDiscordText(message.text, DISCORD_MAX_TEXT_CHARS)
        : [message.text];

    let patch: Record<string, unknown> | undefined;
    let sentMessageId: string | undefined;
    let sentAtMs: number | undefined;

    for (const chunk of chunks) {
      const chunkBlocked = this.#preflightSend(signal);
      if (chunkBlocked) return chunkBlocked;
      const outcome = await this.#sendTextChunk(
        chunk,
        message.roomSeq,
        message.teamHubMessageId,
        undefined,
        signal,
      );
      if (!outcome.ok) return outcome;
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
      if (chunkBlocked) return chunkBlocked;
      const isLast = i === chunks.length - 1;
      const outcome = await this.#sendTextChunk(
        chunks[i]!,
        card.roomSeq,
        card.teamHubMessageId,
        isLast ? components : undefined,
        signal,
      );
      if (!outcome.ok) {
        if (i > 0) this.#cards.recordSentChunkProgress(card.state, i);
        return outcome;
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
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    try {
      const dm = await this.#ensureDmChannelId(signal);
      const afterDmBlocked = this.#preflightSend(signal);
      if (afterDmBlocked) return afterDmBlocked;
      const sent = await sendDiscordOutboundMedia({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        channelId: dm.channelId,
        media,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
      const quotePatch =
        media.teamHubMessageId && typeof sent?.id === "string" && sent.id
          ? this.recordInboundMessageId(
              this.#scopedMessageId(dm.channelId, sent.id),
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
        ...(patch ? { adapterStatePatch: patch } : {}),
      };
    } catch (err) {
      return this.#mapSendError(
        err,
        media.roomSeq,
        "channels.discord_media_send_failed",
        signal,
      );
    }
  }

  async setTyping(active: boolean, callSignal?: AbortSignal): Promise<void> {
    const signal = this.#resolveSignal(callSignal);
    if (
      !active ||
      !this.#dmChannelId ||
      this.#fatalErrorCode ||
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
  ): Promise<SendOutcome> {
    try {
      const dm = await this.#ensureDmChannelId(signal);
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
      });
      const sentMessageId =
        typeof sent?.id === "string" && sent.id.trim()
          ? sent.id.trim()
          : undefined;
      const parsedTs = sent?.timestamp ? Date.parse(sent.timestamp) : NaN;
      const sentAtMs =
        Number.isFinite(parsedTs) && parsedTs > 0
          ? parsedTs
          : discordSnowflakeToTimestampMs(sentMessageId);
      const quotePatch =
        teamHubMessageId && sentMessageId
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
        ...(sentMessageId !== undefined ? { sentMessageId } : {}),
        ...(sentAtMs !== undefined ? { sentAtMs } : {}),
        ...(patch ? { adapterStatePatch: patch } : {}),
      };
    } catch (err) {
      return this.#mapSendError(
        err,
        roomSeq,
        "channels.discord_send_failed",
        signal,
      );
    }
  }

  #mapSendError(
    err: unknown,
    roomSeq: number,
    logEvent: string,
    signal?: AbortSignal,
  ): SendOutcome {
    if (err instanceof AirgapBlockedError || isNodeAirgapBlockingOutbound()) {
      return { ok: false, retryable: false, errorCode: "AIRGAP_BLOCKED" };
    }
    if (signal?.aborted) {
      return { ok: false, retryable: false, errorCode: "CHANNEL_ABORTED" };
    }
    if (err instanceof DiscordApiError) {
      if (err.httpStatus === 401) {
        this.#fatalErrorCode = "DISCORD_UNAUTHORIZED";
        this.#fatalRuntimeStatus = "auth_expired";
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          errorCode: "DISCORD_UNAUTHORIZED",
          runtimeStatus: "auth_expired",
        };
      }
      if (err.httpStatus === 429) {
        const retrySec = Math.max(Math.ceil(err.retryAfterSec ?? 15), 1);
        this.#cooldownUntilMs = Date.now() + retrySec * 1000;
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          errorCode: "DISCORD_RATE_LIMITED",
          runtimeStatus: "cooldown",
          cooldownSec: retrySec,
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
          errorCode: "DISCORD_SEND_REJECTED",
        };
      }
    }
    this.#logger.log("warn", logEvent, {
      binding_id: this.#bindingId,
      room_seq: roomSeq,
      error: redactDiscordToken(String(err), this.#botToken),
    });
    return {
      ok: false,
      retryable: true,
      errorCode: "DISCORD_NETWORK_ERROR",
    };
  }

  async #handleMessage(
    msg: DiscordMessage,
    ctx: AdapterRunContext,
  ): Promise<void> {
    if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;
    // Strictly private DM only: reject every guild message and non-DM channel.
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

    const channelId =
      typeof msg.channel_id === "string" ? msg.channel_id.trim() : "";
    const messageId = typeof msg.id === "string" ? msg.id.trim() : "";
    if (!channelId || !messageId) return;

    const hasMedia = hasDiscordInboundMedia(msg);
    const text = typeof msg.content === "string" ? msg.content.trim() : "";
    const isPlainTextMessage = !hasMedia && text.length > 0;

    // Unbound state: strictly accept only a 6-char pairing code from plain text.
    if (!this.#remoteUserId) {
      const code = isPlainTextMessage
        ? extractDiscordPairingCode(msg.content)
        : undefined;
      if (!code || !ctx.onClaimPairing) {
        return;
      }
      const outcome = await ctx.onClaimPairing({
        senderExternalId: senderId,
        code,
        remoteDisplayName: formatDiscordDisplayName(author),
        adapterStatePatch: { dm_channel_id: channelId },
      });
      if (outcome.claimed) {
        this.#remoteUserId = outcome.remoteUserId || senderId;
        this.#dmChannelId = channelId;
        this.#dmChannelOwnerId = this.#remoteUserId;
        const greetingSignal = this.#resolveSignal(ctx.signal);
        if (!this.#preflightSend(greetingSignal)) {
          const authorized = ctx.verifyBindingActive
            ? await ctx.verifyBindingActive(greetingSignal).catch(() => false)
            : true;
          if (authorized && !this.#preflightSend(greetingSignal)) {
            await this.#sendTextChunk(
              formatChannelPairedGreeting(),
              0,
              undefined,
              undefined,
              greetingSignal,
            ).catch(() => undefined);
          }
        }
      }
      return;
    }

    // Bound state: strictly enforce single-owner isolation with zero leak.
    if (senderId !== this.#remoteUserId) return;
    this.#dmChannelId = channelId;
    this.#dmChannelOwnerId = this.#remoteUserId;

    const attachments = await downloadDiscordInboundAttachments({
      bindingId: this.#bindingId,
      message: msg,
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      abortSignal: ctx.signal,
      ...(this.#allowedCdnOrigin
        ? { allowedCdnOrigin: this.#allowedCdnOrigin }
        : {}),
    });
    if (!text && attachments.length === 0) return;

    let contextMessageIds: string[] | undefined;
    let quotedText: string | undefined;
    const refMsgId = msg.message_reference?.message_id?.trim();
    if (refMsgId) {
      const refScopedId = this.#scopedMessageId(channelId, refMsgId);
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

    await ctx.onInbound({
      externalId: this.#scopedMessageId(channelId, messageId),
      senderExternalId: senderId,
      text,
      hasMedia,
      allowTextDecisionReply: isPlainTextMessage,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(contextMessageIds ? { contextMessageIds } : {}),
      ...(quotedText ? { quotedText } : {}),
      receivedAtMs: providerTimestampMs ?? Date.now(),
      ...(providerTimestampMs !== undefined ? { providerTimestampMs } : {}),
      adapterStatePatch: { dm_channel_id: channelId },
    });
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
