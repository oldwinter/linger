import { sleep } from "@linger/service-kit";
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
  OutboundChannelCard,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../../adapter.js";
import { buildChannelCallbackDeferralProbe } from "../../card-ref.js";
import { parsePendingCardState } from "../../pending-card-codec.js";
import {
  buildSlackCardBlocks,
  parseSlackCardAction,
  slackCardDecisionTag,
  type SlackPersistedCardRef,
} from "./cards.js";
import {
  extractSlackPairingCode,
  splitSlackPlainText,
  splitSlackText,
} from "./markdown.js";
import {
  downloadSlackAttachment,
  openSlackDm,
  postSlackMessage,
  sendSlackOutboundMedia,
  testSlackConnection,
  updateSlackMessage,
} from "./rest.js";
import {
  SlackSocketClient,
  type SlackWebSocketFactory,
} from "./socket-client.js";
import {
  SLACK_CAPABILITIES,
  SLACK_MAX_DEDUP_ENTRIES,
  SLACK_MAX_DEDUP_TTL_MS,
  SLACK_MAX_INBOUND_QUEUE,
  SLACK_MAX_TEXT_CHARS,
  SlackApiError,
  SlackPermanentError,
  isValidSlackAppToken,
  isValidSlackBotToken,
  type SlackEnvelope,
  type SlackMessage,
} from "./protocol.js";

export interface SlackAdapterOptions {
  readonly bindingId: string;
  readonly appToken: string;
  readonly botToken: string;
  readonly botId?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: SlackWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly baseOriginOverride?: string;
}

interface QueueItem {
  readonly message: SlackMessage;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}
interface CardContext {
  readonly messageTs: string;
  readonly channel: string;
  readonly selected: Set<number>;
  readonly revision: number;
}

interface QueuedCardUpdate {
  readonly key: string;
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly ref: SlackPersistedCardRef;
  readonly allowClearedCard?: boolean;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}

interface DeferredInteractive {
  readonly payload: Record<string, unknown>;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}

const MAX_CARD_UPDATE_RETRIES = 5;
const MAX_DEFERRED_INTERACTIVE = 64;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function nested(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) current = record(current)?.[key];
  return current;
}
/** Slack Socket Mode personal DM adapter. It acknowledges envelopes before bounded business work. */
export class SlackAdapter implements ChannelAdapter {
  readonly provider = "slack" as const;
  readonly capabilities = SLACK_CAPABILITIES;
  readonly #bindingId: string;
  readonly #appToken: string;
  readonly #botToken: string;
  readonly #botId: string | undefined;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #baseOriginOverride: string | undefined;
  readonly #webSocketFactory: SlackWebSocketFactory | undefined;
  readonly #seenEnvelopeIds = new Map<string, number>();
  readonly #seenEventIds = new Map<string, number>();
  readonly #seenMessageKeys = new Map<string, number>();
  readonly #quoteCache = new Map<string, string>();
  readonly #queue: QueueItem[] = [];
  readonly #cardUpdates = new Map<string, QueuedCardUpdate>();
  readonly #cardUpdateQueue: string[] = [];
  readonly #deferredInteractive: DeferredInteractive[] = [];
  readonly #dmChannels = new Map<string, string>();
  #remoteUserId: string | undefined;
  #cooldownUntilMs: number;
  #runSignal: AbortSignal | undefined;
  #client: SlackSocketClient | undefined;
  #draining = false;
  #drainingCardUpdates = false;
  #pendingCard: PendingCardState | undefined;
  #activeCardRef: SlackPersistedCardRef | undefined;
  #cardContext: CardContext | undefined;

  constructor(options: SlackAdapterOptions) {
    if (
      !isValidSlackAppToken(options.appToken) ||
      !isValidSlackBotToken(options.botToken)
    )
      throw new Error("Invalid Slack token format");
    this.#bindingId = options.bindingId;
    this.#appToken = options.appToken.trim();
    this.#botToken = options.botToken.trim();
    this.#botId = options.botId?.trim() || undefined;
    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#baseOriginOverride = options.baseOriginOverride;
    this.#webSocketFactory = options.webSocketFactory;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;
    this.#pendingCard =
      options.initialPendingCard ??
      parsePendingCardState(record(options.initialState?.pending_card));
    this.syncAdapterCardState(options.initialState);
    const savedDm = options.initialState?.dm_channel_id;
    if (this.#remoteUserId && typeof savedDm === "string" && savedDm.trim())
      this.#dmChannels.set(this.#remoteUserId, savedDm.trim());
  }

  splitText(markdown: string): readonly string[] {
    return splitSlackText(markdown, SLACK_MAX_TEXT_CHARS);
  }
  splitPlainText(value: string): readonly string[] {
    return splitSlackPlainText(value, SLACK_MAX_TEXT_CHARS);
  }
  canSend(): SendPreflight {
    if (isNodeAirgapBlockingOutbound())
      return { ok: false, errorCode: "AIRGAP_BLOCKED", runtimeStatus: "error" };
    if (this.#cooldownUntilMs > Date.now())
      return {
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil((this.#cooldownUntilMs - Date.now()) / 1000),
      };
    if (!this.#remoteUserId)
      return { ok: false, errorCode: "SLACK_NOT_PAIRED" };
    return { ok: true };
  }
  getConnectionGeneration(): number {
    return this.#client ? 1 : 0;
  }
  syncRateLimitUntil(untilMs: number): void {
    this.#cooldownUntilMs = Math.max(this.#cooldownUntilMs, untilMs);
  }
  syncAdapterCardState(state: Record<string, unknown> | undefined): void {
    const ref = record(state?.active_card_ref);
    if (!ref || typeof ref.decisionId !== "string") {
      this.#activeCardRef = undefined;
      return;
    }
    this.#activeCardRef = ref as unknown as SlackPersistedCardRef;
    if (
      typeof ref.messageId === "string" &&
      typeof state?.dm_channel_id === "string"
    )
      this.#cardContext = {
        messageTs: ref.messageId,
        channel: state.dm_channel_id,
        selected: new Set(
          Array.isArray(ref.selectedCheckboxes)
            ? ref.selectedCheckboxes.filter(
                (item): item is number => typeof item === "number",
              )
            : [],
        ),
        revision:
          typeof ref.selectionRevision === "number" ? ref.selectionRevision : 0,
      };
  }
  syncPendingCard(card: PendingCardState | undefined): void {
    this.#pendingCard = card;
    if (!card) {
      this.#activeCardRef = undefined;
      this.#cardContext = undefined;
    }
  }
  getPendingCardStatePatch(
    card: PendingCardState,
  ): Record<string, unknown> | undefined {
    if (!this.#cardContext) return undefined;
    const ref: SlackPersistedCardRef = {
      tag: slackCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      messageId: this.#cardContext.messageTs,
      ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
      selectedCheckboxes: [...this.#cardContext.selected].sort((a, b) => a - b),
      selectionRevision: this.#cardContext.revision,
    };
    this.#activeCardRef = ref;
    return { active_card_ref: ref };
  }
  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    if (!externalId.trim() || !teamHubMessageId.trim()) return undefined;
    this.#quoteCache.set(externalId.trim(), teamHubMessageId.trim());
    while (this.#quoteCache.size > SLACK_MAX_DEDUP_ENTRIES)
      this.#quoteCache.delete(this.#quoteCache.keys().next().value as string);
    return {
      quote_cache: [...this.#quoteCache].map(([id, messageId]) => ({
        id,
        messageId,
      })),
    };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    const airgapController = new AbortController();
    const signal = AbortSignal.any([ctx.signal, airgapController.signal]);
    const offAirgap = onNodeAirgapChange((enabled) => {
      if (enabled && !airgapController.signal.aborted) {
        this.#client?.close();
        airgapController.abort(
          new AirgapBlockedError(
            "Air-Gapped Mode is active: Slack adapter stopped.",
          ),
        );
      }
    });
    this.#runSignal = signal;
    this.#client = new SlackSocketClient({
      bindingId: this.#bindingId,
      appToken: this.#appToken,
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      ...(this.#webSocketFactory
        ? { webSocketFactory: this.#webSocketFactory }
        : {}),
      sleepImpl: this.#sleepImpl,
      ...(this.#baseOriginOverride
        ? { baseOriginOverride: this.#baseOriginOverride }
        : {}),
      onConnected: () => {
        void ctx.onStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
        });
      },
      onEnvelope: (envelope) => this.#onEnvelope(envelope, ctx),
      onFatalError: async (error) => {
        await ctx.onStatus({
          runtimeStatus: "auth_expired",
          errorCode: error.errorCode,
        });
        this.#logger.log("warn", "channels.slack_permanent_error", {
          binding_id: this.#bindingId,
          error_code: error.errorCode,
        });
      },
    });
    try {
      await this.#client.start(signal);
    } finally {
      offAirgap();
      this.#client.close();
      this.#client = undefined;
      this.#runSignal = undefined;
      this.#queue.length = 0;
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ok: false,
        retryable: blocked.errorCode === "SLACK_RATE_LIMITED",
        confirmedNotSent: true,
        errorCode: blocked.errorCode,
      };
    try {
      const channel = await this.#getDmChannel(message.signal);
      let lastTs: string | undefined;
      const chunks = splitSlackText(message.text, SLACK_MAX_TEXT_CHARS);
      for (const [index, chunk] of chunks.entries()) {
        const result = await postSlackMessage({
          botToken: this.#botToken,
          channel,
          text: chunk,
          fetchImpl: this.#fetchImpl,
          signal: message.signal,
          baseOriginOverride: this.#baseOriginOverride,
          ...(index === 0 && message.beforePhysicalSend
            ? { beforePhysicalSend: message.beforePhysicalSend }
            : {}),
          ...(index === 0 && message.disarmPhysicalSend
            ? { disarmPhysicalSend: message.disarmPhysicalSend }
            : {}),
        });
        lastTs = result.ts ?? lastTs;
      }
      return { ok: true, ...(lastTs ? { sentMessageId: lastTs } : {}) };
    } catch (error) {
      return this.#mapSendError(error);
    }
  }
  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: blocked.errorCode,
      };
    try {
      const channel = await this.#getDmChannel(card.signal);
      const result = await postSlackMessage({
        botToken: this.#botToken,
        channel,
        text:
          card.state.kind === "approval"
            ? card.state.title
            : (card.state.questions[card.state.currentIndex]?.prompt ??
              card.state.title),
        blocks: buildSlackCardBlocks(card.state),
        fetchImpl: this.#fetchImpl,
        signal: card.signal,
        baseOriginOverride: this.#baseOriginOverride,
        beforePhysicalSend: card.beforePhysicalSend,
        disarmPhysicalSend: card.disarmPhysicalSend,
      });
      if (result.ts) {
        this.#cardContext = {
          messageTs: result.ts,
          channel,
          selected: new Set(),
          revision: 0,
        };
        this.#pendingCard = card.state;
        return {
          ok: true,
          sentMessageId: result.ts,
          adapterStatePatch: this.getPendingCardStatePatch(card.state),
        };
      }
      return { ok: true };
    } catch (error) {
      return this.#mapSendError(error);
    }
  }
  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: blocked.errorCode,
      };
    try {
      return await sendSlackOutboundMedia({
        botToken: this.#botToken,
        channel: await this.#getDmChannel(media.signal),
        bytes: media.bytes,
        filename: media.filename,
        mediaType: media.mediaType,
        fetchImpl: this.#fetchImpl,
        signal: media.signal,
        baseOriginOverride: this.#baseOriginOverride,
        beforePhysicalSend: media.beforePhysicalSend,
        disarmPhysicalSend: media.disarmPhysicalSend,
      });
    } catch (error) {
      return this.#mapSendError(error);
    }
  }

  async #getDmChannel(signal?: AbortSignal): Promise<string> {
    if (!this.#remoteUserId)
      throw new SlackPermanentError(
        "SLACK_NOT_PAIRED",
        "Pair the Slack owner account before sending a message.",
      );
    const existing = this.#dmChannels.get(this.#remoteUserId);
    if (existing) return existing;
    const channel = await openSlackDm({
      botToken: this.#botToken,
      userId: this.#remoteUserId,
      fetchImpl: this.#fetchImpl,
      signal,
      baseOriginOverride: this.#baseOriginOverride,
    });
    this.#dmChannels.set(this.#remoteUserId, channel);
    return channel;
  }
  #mapSendError(error: unknown): SendOutcome {
    if (error instanceof SlackApiError) {
      if (error.retryAfterSec !== undefined)
        this.#cooldownUntilMs = Date.now() + error.retryAfterSec * 1000;
      return {
        ok: false,
        retryable:
          error.httpStatus === 429 ||
          error.httpStatus >= 500 ||
          error.httpStatus === 0,
        confirmedNotSent: error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : error.httpStatus === 429
            ? "SLACK_RATE_LIMITED"
            : "SLACK_SEND_FAILED",
      };
    }
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode:
        error instanceof SlackPermanentError
          ? error.errorCode
          : "SLACK_SEND_FAILED",
    };
  }

  #onEnvelope(envelope: SlackEnvelope, ctx: AdapterRunContext): void {
    const envelopeId = text(envelope.envelope_id);
    if (envelopeId) {
      const now = Date.now();
      this.#prune(this.#seenEnvelopeIds, now);
      if (this.#seenEnvelopeIds.has(envelopeId)) return;
      this.#seenEnvelopeIds.set(envelopeId, now);
    }
    if (envelope.type === "hello") return;
    const payload = record(envelope.payload);
    if (!payload) return;
    if (envelope.type === "events_api") {
      const event = record(payload.event);
      if (event) this.#enqueue({ message: event, ctx, attempt: 0 });
      return;
    }
    if (envelope.type === "interactive") {
      void this.#handleInteractive(payload, ctx, 0);
    }
  }
  #enqueue(item: QueueItem): void {
    if (this.#queue.length >= SLACK_MAX_INBOUND_QUEUE) {
      this.#queue.shift();
      this.#logger.log("warn", "channels.slack_inbound_queue_full", {
        binding_id: this.#bindingId,
      });
    }
    this.#queue.push(item);
    void this.#drain();
  }
  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (
        this.#queue.length &&
        !this.#runSignal?.aborted &&
        !isNodeAirgapBlockingOutbound()
      ) {
        const item = this.#queue.shift();
        if (item)
          await this.#handleMessage(item.message, item.ctx, item.attempt);
      }
    } finally {
      this.#draining = false;
    }
  }
  #prune(map: Map<string, number>, now: number): void {
    for (const [key, at] of map)
      if (at + SLACK_MAX_DEDUP_TTL_MS < now) map.delete(key);
    while (map.size > SLACK_MAX_DEDUP_ENTRIES)
      map.delete(map.keys().next().value as string);
  }

  #cardIdentityMatches(ref: SlackPersistedCardRef): boolean {
    const active = this.#activeCardRef;
    return Boolean(
      active &&
      active.messageId === ref.messageId &&
      active.tag === ref.tag &&
      active.decisionId === ref.decisionId &&
      active.kind === ref.kind &&
      active.version === ref.version &&
      active.stepIndex === ref.stepIndex &&
      active.selectionRevision === ref.selectionRevision,
    );
  }

  #enqueueCardUpdate(item: QueuedCardUpdate): void {
    if (
      item.attempt > MAX_CARD_UPDATE_RETRIES ||
      item.ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    )
      return;
    if (!this.#cardUpdates.has(item.key)) this.#cardUpdateQueue.push(item.key);
    this.#cardUpdates.set(item.key, item);
    void this.#drainCardUpdates();
  }

  async #drainCardUpdates(): Promise<void> {
    if (this.#drainingCardUpdates) return;
    this.#drainingCardUpdates = true;
    try {
      while (this.#cardUpdateQueue.length) {
        const key = this.#cardUpdateQueue.shift();
        if (!key) continue;
        const item = this.#cardUpdates.get(key);
        if (!item) continue;
        this.#cardUpdates.delete(key);
        await this.#sleepImpl(
          Math.min(5_000, 100 * 2 ** item.attempt),
          item.ctx.signal,
        ).catch(() => undefined);
        if (
          item.ctx.signal.aborted ||
          isNodeAirgapBlockingOutbound() ||
          (!this.#activeCardRef
            ? !item.allowClearedCard
            : !this.#cardIdentityMatches(item.ref))
        )
          continue;
        try {
          await updateSlackMessage({
            botToken: this.#botToken,
            channel: item.channel,
            ts: item.ts,
            text: item.text,
            blocks: item.blocks,
            fetchImpl: this.#fetchImpl,
            signal: item.ctx.signal,
            baseOriginOverride: this.#baseOriginOverride,
          });
          if (item.allowClearedCard && this.#cardIdentityMatches(item.ref)) {
            this.#activeCardRef = undefined;
            this.#cardContext = undefined;
          }
        } catch {
          this.#enqueueCardUpdate({ ...item, attempt: item.attempt + 1 });
        }
      }
    } finally {
      this.#drainingCardUpdates = false;
    }
  }

  #deferInteractive(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
  ): void {
    if (attempt > MAX_CARD_UPDATE_RETRIES || ctx.signal.aborted) return;
    if (this.#deferredInteractive.length >= MAX_DEFERRED_INTERACTIVE)
      this.#deferredInteractive.shift();
    this.#deferredInteractive.push({ payload, ctx, attempt });
    void this.#sleepImpl(Math.min(5_000, 100 * 2 ** attempt), ctx.signal)
      .then(() => {
        const item = this.#deferredInteractive.shift();
        if (item && !item.ctx.signal.aborted && !isNodeAirgapBlockingOutbound())
          void this.#handleInteractive(item.payload, item.ctx, item.attempt);
      })
      .catch(() => undefined);
  }
  #duplicate(message: SlackMessage): boolean {
    const now = Date.now();
    this.#prune(this.#seenEventIds, now);
    this.#prune(this.#seenMessageKeys, now);
    const eventId = text(message.event_id);
    const messageKey =
      message.channel && message.ts ? `${message.channel}:${message.ts}` : "";
    if (
      (eventId && this.#seenEventIds.has(eventId)) ||
      (messageKey && this.#seenMessageKeys.has(messageKey))
    )
      return true;
    if (eventId) this.#seenEventIds.set(eventId, now);
    if (messageKey) this.#seenMessageKeys.set(messageKey, now);
    return false;
  }
  async #handleMessage(
    message: SlackMessage,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<void> {
    if (
      message.type !== "message" ||
      message.channel_type !== "im" ||
      message.bot_id ||
      message.user === undefined ||
      !message.user ||
      message.user === this.#botId
    )
      return;
    if (message.subtype !== undefined && message.subtype !== "file_share")
      return;
    if (this.#duplicate(message)) return;
    const sender = message.user;
    const externalId =
      text(message.event_id) || `${message.channel ?? ""}:${message.ts ?? ""}`;
    if (!this.#remoteUserId) {
      const code = extractSlackPairingCode(text(message.text));
      if (!code || !ctx.onClaimPairing) return;
      const claim = await ctx.onClaimPairing({
        senderExternalId: sender,
        code,
        adapterStatePatch: { remote_user_id: sender },
      });
      if (claim.claimed) {
        this.#remoteUserId = claim.remoteUserId ?? sender;
        await this.sendText({
          text: formatChannelPairedGreeting(),
          roomSeq: 0,
          signal: ctx.signal,
        });
        await ctx.onStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          adapterStatePatch: { remote_user_id: this.#remoteUserId },
        });
      }
      return;
    }
    if (sender !== this.#remoteUserId) return;
    const files = Array.isArray(message.files) ? message.files : [];
    let attachments: InboundChannelMessage["attachments"];
    let mediaFailed = false;
    if (files.length) {
      const downloaded: NonNullable<
        InboundChannelMessage["attachments"]
      >[number][] = [];
      for (const file of files) {
        try {
          const bytes = await downloadSlackAttachment({
            botToken: this.#botToken,
            file,
            fetchImpl: this.#fetchImpl,
            signal: ctx.signal,
          });
          downloaded.push({
            filename: text(file.name) || text(file.title) || "attachment",
            ...(file.mimetype ? { mediaType: file.mimetype } : {}),
            bytes,
          });
        } catch {
          mediaFailed = true;
          if (attempt < 3) {
            await this.#sleepImpl(
              Math.min(10_000, 500 * 2 ** attempt),
              ctx.signal,
            ).catch(() => undefined);
            if (!ctx.signal.aborted) {
              this.#enqueue({ message, ctx, attempt: attempt + 1 });
              return;
            }
          }
        }
      }
      if (downloaded.length) attachments = downloaded;
    }
    await ctx.onInbound({
      externalId,
      senderExternalId: sender,
      text: text(message.text),
      ...(attachments ? { attachments } : {}),
      ...(files.length
        ? { hasMedia: true, allowTextDecisionReply: false }
        : {}),
      ...(message.thread_ts && message.thread_ts !== message.ts
        ? { hasQuoteReference: true, replyToExternalId: message.thread_ts }
        : {}),
      receivedAtMs: Date.now(),
      ...(mediaFailed
        ? { adapterStatePatch: { last_media_error: "download_failed" } }
        : {}),
    });
  }
  async #handleInteractive(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<void> {
    const actions = Array.isArray(payload.actions) ? payload.actions : [];
    const action = record(actions[0]);
    const userId = text(nested(payload, "user", "id"));
    if (!action || !this.#remoteUserId || userId !== this.#remoteUserId) return;
    const parsed = parseSlackCardAction(
      text(action.action_id) || text(action.value),
    );
    if (!parsed) return;
    const callbackMessageId = text(nested(payload, "message", "ts"));
    const deferIfNeeded = (): void => {
      if (
        ctx.shouldDeferCardCallback?.(
          buildChannelCallbackDeferralProbe(parsed, callbackMessageId),
        )
      )
        this.#deferInteractive(payload, ctx, attempt + 1);
    };
    const pending = this.#pendingCard;
    const active = this.#activeCardRef;
    if (!pending || !active || text(active.messageId) !== callbackMessageId) {
      deferIfNeeded();
      return;
    }
    if (
      parsed.tag !== active.tag ||
      parsed.tag !== slackCardDecisionTag(pending.decisionId) ||
      active.decisionId !== pending.decisionId ||
      parsed.version !== active.version ||
      (pending.kind === "approval") !== (parsed.kind === "approval") ||
      (pending.kind === "question" &&
        (active.stepIndex !== pending.currentIndex ||
          (parsed.kind !== "approval" &&
            parsed.stepIndex !== pending.currentIndex)))
    ) {
      deferIfNeeded();
      return;
    }
    if (pending.kind === "question") {
      const question = pending.questions[pending.currentIndex];
      if (
        !question ||
        ((parsed.kind === "radio" || parsed.kind === "checkbox_toggle") &&
          parsed.optionIndex >= question.options.length)
      )
        return;
      if (
        (parsed.kind === "checkbox_toggle" ||
          parsed.kind === "checkbox_submit") &&
        (parsed.selectionRevision === undefined ||
          parsed.selectionRevision !== active.selectionRevision ||
          parsed.selectionRevision !== (this.#cardContext?.revision ?? 0))
      ) {
        deferIfNeeded();
        return;
      }
    }
    const channel =
      text(nested(payload, "channel", "id")) || this.#cardContext?.channel;
    if (!channel) return;
    if (parsed.kind === "checkbox_toggle") {
      if (
        pending.kind !== "question" ||
        pending.questions[pending.currentIndex]?.input !== "checkbox"
      )
        return;
      const beforeIdentity = { ...active };
      const nextSelected = new Set(this.#cardContext?.selected ?? []);
      if (nextSelected.has(parsed.optionIndex))
        nextSelected.delete(parsed.optionIndex);
      else nextSelected.add(parsed.optionIndex);
      const nextRevision = (active.selectionRevision ?? 0) + 1;
      const nextRef: SlackPersistedCardRef = {
        ...active,
        selectedCheckboxes: [...nextSelected].sort((a, b) => a - b),
        selectionRevision: nextRevision,
      };
      const persisted = await ctx
        .onStatus({
          runtimeStatus: "connected",
          adapterStatePatch: { active_card_ref: nextRef },
        })
        .then((result) => result !== false)
        .catch(() => false);
      if (!persisted) {
        this.#deferInteractive(payload, ctx, attempt + 1);
        return;
      }
      if (
        ctx.signal.aborted ||
        isNodeAirgapBlockingOutbound() ||
        !this.#cardIdentityMatches(beforeIdentity) ||
        this.#pendingCard !== pending
      )
        return;
      this.#cardContext = {
        messageTs: beforeIdentity.messageId ?? callbackMessageId,
        channel,
        selected: nextSelected,
        revision: nextRevision,
      };
      this.#activeCardRef = nextRef;
      this.#enqueueCardUpdate({
        key: `${channel}:${callbackMessageId}`,
        channel,
        ts: callbackMessageId,
        text: pending.questions[pending.currentIndex]?.prompt ?? pending.title,
        blocks: buildSlackCardBlocks(pending, nextSelected, nextRevision),
        ref: nextRef,
        ctx,
        attempt: 0,
      });
      return;
    }
    if (!ctx.onCardAction) return;
    const preSubmitRef = { ...active };
    const preSubmitPending = pending;
    const answerText =
      parsed.kind === "approval"
        ? parsed.approve
          ? "1"
          : "2"
        : parsed.kind === "checkbox_submit"
          ? [...(this.#cardContext?.selected ?? [])]
              .sort((a, b) => a - b)
              .map((index) => String(index + 1))
              .join(",")
          : String(parsed.optionIndex + 1);
    const result = await ctx.onCardAction({
      externalId:
        text(payload.action_ts) ||
        `${pending.decisionId}:${String(parsed.version)}`,
      senderExternalId: userId,
      decisionId: pending.decisionId,
      expectedVersion: parsed.version,
      ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
      answerText,
      signal: ctx.signal,
    });
    if (result === "deferred" || result === "error") {
      this.#deferInteractive(payload, ctx, attempt + 1);
      return;
    }
    if (result !== "submitted") return;
    this.#enqueueCardUpdate({
      key: `${channel}:${callbackMessageId}`,
      channel,
      ts: callbackMessageId,
      text: `${preSubmitPending.title}\n\nSubmitted`,
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: `${preSubmitPending.title}\n\n_Sent_` },
        },
      ],
      ref: preSubmitRef,
      allowClearedCard: true,
      ctx,
      attempt: 0,
    });
    this.#pendingCard = undefined;
  }
}

export { testSlackConnection };
