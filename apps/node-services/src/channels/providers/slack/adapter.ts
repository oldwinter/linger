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
  resolveSlackRateLimitCooldownSec,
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
import { nested, record, text } from "./adapter-helpers.js";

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
  readonly connectionGeneration: number;
}
interface CardContext {
  readonly messageTs: string;
  readonly channel: string;
  readonly selected: Set<number>;
  readonly revision: number;
}

interface DeferredCardReceipt {
  readonly key: string;
  readonly ref: SlackPersistedCardRef & { readonly channel: string };
}

interface CardUpdateInput {
  readonly key: string;
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly ref: SlackPersistedCardRef;
  readonly allowClearedCard?: boolean;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
  readonly clearPendingRedraw?: boolean;
}

interface QueuedCardUpdate extends CardUpdateInput {
  readonly id: string;
  readonly controller: AbortController;
}

interface DeferredInteractive {
  readonly id: string;
  readonly controller: AbortController;
  readonly payload: Record<string, unknown>;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}

const MAX_CARD_UPDATE_RETRIES = 5;
const MAX_DEFERRED_INTERACTIVE = 64;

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
  readonly #inFlightMessageKeys = new Set<string>();
  readonly #quoteCache = new Map<string, string>();
  readonly #queue: QueueItem[] = [];
  readonly #cardUpdates = new Map<string, QueuedCardUpdate>();
  readonly #cardUpdateQueue: string[] = [];
  readonly #deferredInteractive = new Map<string, DeferredInteractive>();
  readonly #deferredCardReceipts = new Map<string, DeferredCardReceipt>();
  readonly #interactionLocks = new Map<string, Promise<void>>();
  readonly #dmChannels = new Map<string, string>();
  #remoteUserId: string | undefined;
  #cooldownUntilMs: number;
  #rateLimitGeneration = 0;
  #connectionGeneration = 0;
  #connected = false;
  #runSignal: AbortSignal | undefined;
  #client: SlackSocketClient | undefined;
  #draining = false;
  #drainingCardUpdates = false;
  #pendingCard: PendingCardState | undefined;
  #activeCardRef: SlackPersistedCardRef | undefined;
  #cardContext: CardContext | undefined;
  #cardGeneration = 0;
  #queueSequence = 0;
  #runContext: AdapterRunContext | undefined;
  #pendingRedraw: Record<string, unknown> | undefined;

  #cardKey(card: PendingCardState): string {
    return [
      card.decisionId,
      card.version,
      card.kind === "question" ? card.currentIndex : "approval",
    ].join(":");
  }

  async #withInteractionLock(
    key: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous = this.#interactionLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(operation);
    const chain = queued.then(() => gate);
    this.#interactionLocks.set(key, chain);
    try {
      await queued;
    } finally {
      release();
      if (this.#interactionLocks.get(key) === chain)
        this.#interactionLocks.delete(key);
    }
  }

  #hydrateCardContext(channelFallback?: string): void {
    const ref = this.#activeCardRef;
    const messageTs = text(ref?.messageId);
    const channel =
      channelFallback ||
      (ref &&
      typeof (ref as unknown as Record<string, unknown>).channel === "string"
        ? text((ref as unknown as Record<string, unknown>).channel)
        : "");
    if (!ref || !messageTs || !channel) return;
    const selected = new Set(
      Array.isArray(ref.selectedCheckboxes)
        ? ref.selectedCheckboxes.filter(
            (item): item is number =>
              typeof item === "number" &&
              Number.isSafeInteger(item) &&
              item >= 0,
          )
        : [],
    );
    this.#cardContext = {
      messageTs,
      channel,
      selected,
      revision:
        typeof ref.selectionRevision === "number" &&
        Number.isSafeInteger(ref.selectionRevision) &&
        ref.selectionRevision >= 0
          ? ref.selectionRevision
          : 0,
    };
    if (this.#remoteUserId) this.#dmChannels.set(this.#remoteUserId, channel);
  }

  #abortCardWork(): void {
    for (const item of this.#cardUpdates.values()) item.controller.abort();
    this.#cardUpdates.clear();
    this.#cardUpdateQueue.length = 0;
    for (const item of this.#deferredInteractive.values())
      item.controller.abort();
    this.#deferredInteractive.clear();
    this.#deferredCardReceipts.clear();
  }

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
    const now = Date.now();
    if (this.#cooldownUntilMs > now)
      return {
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil((this.#cooldownUntilMs - now) / 1000),
        cooldownUntil: new Date(this.#cooldownUntilMs).toISOString(),
      };
    if (!this.#remoteUserId)
      return { ok: false, errorCode: "SLACK_NOT_PAIRED" };
    return { ok: true };
  }
  getConnectionGeneration(): number {
    return this.#connectionGeneration;
  }
  getRateLimitGeneration(): number {
    return this.#rateLimitGeneration;
  }
  syncRateLimitUntil(untilMs: number): void {
    if (Number.isFinite(untilMs) && untilMs > this.#cooldownUntilMs) {
      this.#cooldownUntilMs = untilMs;
      this.#rateLimitGeneration += 1;
    }
  }
  #recordRateLimitCooldown(
    retryAfterSec: number,
    anchoredUntilMs?: number,
  ): number {
    const now = Date.now();
    const requestedSec = resolveSlackRateLimitCooldownSec(retryAfterSec);
    const targetUntilMs =
      anchoredUntilMs !== undefined && Number.isFinite(anchoredUntilMs)
        ? anchoredUntilMs
        : now + requestedSec * 1000;
    this.syncRateLimitUntil(targetUntilMs);
    return this.#cooldownUntilMs;
  }
  #cooldownSnapshotFromDeadline(
    effectiveUntilMs: number,
    now = Date.now(),
  ): {
    readonly cooldownSec: number;
    readonly cooldownUntil: string;
  } {
    const untilMs = Math.max(this.#cooldownUntilMs, effectiveUntilMs);
    const remainingMs = Math.max(untilMs - now, 0);
    return {
      cooldownSec: Math.max(1, Math.ceil(remainingMs / 1000)),
      cooldownUntil: new Date(untilMs).toISOString(),
    };
  }
  syncAdapterCardState(state: Record<string, unknown> | undefined): void {
    const ref = record(state?.active_card_ref);
    if (!ref || typeof ref.decisionId !== "string") {
      this.#activeCardRef = undefined;
      return;
    }
    this.#activeCardRef = ref as unknown as SlackPersistedCardRef;
    const redraw = record(state?.pending_card_redraw);
    this.#pendingRedraw = redraw;
    this.#hydrateCardContext(
      typeof state?.dm_channel_id === "string"
        ? state.dm_channel_id
        : undefined,
    );
    if (this.#runContext) this.#schedulePendingRedraw(this.#runContext);
  }
  syncPendingCard(card: PendingCardState | undefined): void {
    if (card?.decisionId !== this.#pendingCard?.decisionId)
      this.#cardGeneration++;
    this.#pendingCard = card;
    if (card) {
      const receipt = this.#deferredCardReceipts.get(this.#cardKey(card));
      if (receipt) {
        this.#activeCardRef = receipt.ref;
        this.#cardContext = {
          messageTs: text(receipt.ref.messageId),
          channel: receipt.ref.channel,
          selected: new Set(receipt.ref.selectedCheckboxes ?? []),
          revision: receipt.ref.selectionRevision ?? 0,
        };
        this.#deferredCardReceipts.delete(receipt.key);
        for (const [key] of this.#deferredCardReceipts)
          if (key.startsWith(`${card.decisionId}:${card.version}:`))
            this.#deferredCardReceipts.delete(key);
      }
    }
    if (!card) {
      this.#activeCardRef = undefined;
      this.#cardContext = undefined;
      this.#abortCardWork();
    }
  }

  #schedulePendingRedraw(ctx: AdapterRunContext): void {
    const pending = this.#pendingCard;
    const ref = this.#activeCardRef;
    const redraw = this.#pendingRedraw;
    if (!pending || !ref || !this.#cardContext || !redraw) return;
    const messageId = text(redraw.messageId);
    const redrawRevision = redraw.selectionRevision;
    if (
      messageId !== ref.messageId ||
      (typeof redrawRevision === "number" &&
        redrawRevision !== this.#cardContext.revision)
    )
      return;
    const channel = text(redraw.channel) || this.#cardContext.channel;
    if (!channel) return;
    this.#enqueueCardUpdate({
      key: `${channel}:${ref.messageId}`,
      channel,
      ts: ref.messageId,
      text:
        pending.kind === "question"
          ? (pending.questions[pending.currentIndex]?.prompt ?? pending.title)
          : pending.title,
      blocks: buildSlackCardBlocks(
        pending,
        this.#cardContext.selected,
        this.#cardContext.revision,
      ),
      ref,
      clearPendingRedraw: true,
      ctx,
      attempt: 0,
    });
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
    this.#runContext = ctx;
    this.#schedulePendingRedraw(ctx);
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
        this.#connected = true;
        this.#connectionGeneration += 1;
        void ctx.onStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedConnectionGeneration: this.#connectionGeneration,
        });
      },
      onDisconnected: () => {
        this.#connected = false;
        this.#connectionGeneration += 1;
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
      this.#connected = false;
      this.#connectionGeneration += 1;
      this.#client.close();
      this.#client = undefined;
      this.#runSignal = undefined;
      this.#runContext = undefined;
      this.#queue.length = 0;
      this.#abortCardWork();
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ...blocked,
        retryable: false,
        confirmedNotSent: true,
      };
    let recordedCooldownUntilMs: number | undefined;
    const onRateLimit = (
      retryAfterSec: number,
      anchoredUntilMs?: number,
    ): void => {
      recordedCooldownUntilMs = this.#recordRateLimitCooldown(
        retryAfterSec,
        anchoredUntilMs,
      );
    };
    try {
      const dm = await this.#getDmChannel(
        message.signal,
        message.beforeAttempt,
        onRateLimit,
      );
      let lastTs: string | undefined;
      let adapterStatePatch: Record<string, unknown> | undefined;
      if (dm.changed) adapterStatePatch = { dm_channel_id: dm.channelId };
      const chunks = splitSlackText(message.text, SLACK_MAX_TEXT_CHARS);
      for (const chunk of chunks) {
        const result = await postSlackMessage({
          botToken: this.#botToken,
          channel: dm.channelId,
          text: chunk,
          fetchImpl: this.#fetchImpl,
          signal: message.signal,
          baseOriginOverride: this.#baseOriginOverride,
          beforeAttempt: message.beforeAttempt,
          onRateLimit,
          ...(message.beforePhysicalSend
            ? { beforePhysicalSend: message.beforePhysicalSend }
            : {}),
          ...(message.disarmPhysicalSend
            ? { disarmPhysicalSend: message.disarmPhysicalSend }
            : {}),
        });
        lastTs = result.ts ?? lastTs;
      }
      return {
        ok: true,
        ...(lastTs ? { sentMessageId: lastTs } : {}),
        ...(adapterStatePatch ? { adapterStatePatch } : {}),
      };
    } catch (error) {
      return this.#mapSendError(error, recordedCooldownUntilMs);
    }
  }
  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ...blocked,
        retryable: false,
        confirmedNotSent: true,
      };
    let recordedCooldownUntilMs: number | undefined;
    const onRateLimit = (
      retryAfterSec: number,
      anchoredUntilMs?: number,
    ): void => {
      recordedCooldownUntilMs = this.#recordRateLimitCooldown(
        retryAfterSec,
        anchoredUntilMs,
      );
    };
    try {
      const dm = await this.#getDmChannel(
        card.signal,
        card.beforeAttempt,
        onRateLimit,
      );
      const result = await postSlackMessage({
        botToken: this.#botToken,
        channel: dm.channelId,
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
        beforeAttempt: card.beforeAttempt,
        onRateLimit,
      });
      if (result.ts) {
        const sentRef = {
          tag: slackCardDecisionTag(card.state.decisionId),
          decisionId: card.state.decisionId,
          kind: card.state.kind,
          version: card.state.version,
          messageId: result.ts,
          channel: dm.channelId,
          ...(card.state.kind === "question"
            ? { stepIndex: card.state.currentIndex }
            : {}),
          selectedCheckboxes: [],
          selectionRevision: 0,
        } as SlackPersistedCardRef & { readonly channel: string };
        const adapterStatePatch = {
          ...(dm.changed ? { dm_channel_id: dm.channelId } : {}),
          active_card_ref: sentRef,
        };
        if (card.deferActivation) {
          const key = this.#cardKey(card.state);
          this.#deferredCardReceipts.set(key, { key, ref: sentRef });
          while (this.#deferredCardReceipts.size > 16)
            this.#deferredCardReceipts.delete(
              this.#deferredCardReceipts.keys().next().value as string,
            );
        } else {
          this.#abortCardWork();
          this.#cardGeneration++;
          this.#cardContext = {
            messageTs: result.ts,
            channel: dm.channelId,
            selected: new Set(),
            revision: 0,
          };
          this.#activeCardRef = sentRef;
          this.#pendingCard = card.state;
        }
        return {
          ok: true,
          sentMessageId: result.ts,
          adapterStatePatch,
        };
      }
      return { ok: true };
    } catch (error) {
      return this.#mapSendError(error, recordedCooldownUntilMs);
    }
  }
  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ...blocked,
        retryable: false,
        confirmedNotSent: true,
      };
    let recordedCooldownUntilMs: number | undefined;
    const onRateLimit = (
      retryAfterSec: number,
      anchoredUntilMs?: number,
    ): void => {
      recordedCooldownUntilMs = this.#recordRateLimitCooldown(
        retryAfterSec,
        anchoredUntilMs,
      );
    };
    try {
      const dm = await this.#getDmChannel(
        media.signal,
        media.beforeAttempt,
        onRateLimit,
      );
      const result = await sendSlackOutboundMedia({
        botToken: this.#botToken,
        channel: dm.channelId,
        bytes: media.bytes,
        filename: media.filename,
        mediaType: media.mediaType,
        fetchImpl: this.#fetchImpl,
        signal: media.signal,
        baseOriginOverride: this.#baseOriginOverride,
        beforePhysicalSend: media.beforePhysicalSend,
        disarmPhysicalSend: media.disarmPhysicalSend,
        beforeAttempt: media.beforeAttempt,
        onRateLimit,
      });
      if (!result.ok) {
        if (recordedCooldownUntilMs !== undefined) {
          const snapshot = this.#cooldownSnapshotFromDeadline(
            recordedCooldownUntilMs,
          );
          return {
            ...result,
            cooldownSec: snapshot.cooldownSec,
            cooldownUntil: snapshot.cooldownUntil,
          };
        }
        return result;
      }
      if (!dm.changed) return result;
      return {
        ...result,
        adapterStatePatch: { dm_channel_id: dm.channelId },
      };
    } catch (error) {
      return this.#mapSendError(error, recordedCooldownUntilMs);
    }
  }

  async #getDmChannel(
    signal?: AbortSignal,
    beforeAttempt?: Parameters<typeof openSlackDm>[0]["beforeAttempt"],
    onRateLimit?: (retryAfterSec: number, cooldownUntilMs: number) => void,
  ): Promise<{ readonly channelId: string; readonly changed: boolean }> {
    if (!this.#remoteUserId)
      throw new SlackPermanentError(
        "SLACK_NOT_PAIRED",
        "Pair the Slack owner account before sending a message.",
      );
    const existing = this.#dmChannels.get(this.#remoteUserId);
    if (existing) return { channelId: existing, changed: false };
    const channel = await openSlackDm({
      botToken: this.#botToken,
      userId: this.#remoteUserId,
      fetchImpl: this.#fetchImpl,
      signal,
      baseOriginOverride: this.#baseOriginOverride,
      beforeAttempt,
      onRateLimit,
    });
    this.#dmChannels.set(this.#remoteUserId, channel);
    return { channelId: channel, changed: true };
  }
  #mapSendError(error: unknown, recordedCooldownUntilMs?: number): SendOutcome {
    if (error instanceof SlackApiError) {
      const intentCasConflict = error.intentCasConflict;
      const rateLimited =
        !intentCasConflict &&
        !error.ambiguousDelivery &&
        error.httpStatus === 429;
      const effectiveUntilMs =
        recordedCooldownUntilMs !== undefined
          ? recordedCooldownUntilMs
          : rateLimited || error.retryAfterSec !== undefined
            ? this.#recordRateLimitCooldown(
                resolveSlackRateLimitCooldownSec(error.retryAfterSec),
              )
            : undefined;
      const cooldown =
        effectiveUntilMs !== undefined
          ? this.#cooldownSnapshotFromDeadline(effectiveUntilMs)
          : undefined;
      const permanentRejection =
        !intentCasConflict &&
        !error.ambiguousDelivery &&
        error.confirmedNotSent &&
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        error.httpStatus !== 401 &&
        error.httpStatus !== 403 &&
        error.httpStatus !== 408 &&
        error.httpStatus !== 409 &&
        error.httpStatus !== 429;
      return {
        ok: false,
        retryable:
          !intentCasConflict &&
          !error.ambiguousDelivery &&
          (error.httpStatus === 408 ||
            error.httpStatus === 429 ||
            error.httpStatus >= 500 ||
            error.httpStatus === 0),
        ...(permanentRejection ? { permanentRejection: true } : {}),
        confirmedNotSent: intentCasConflict ? false : error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        intentCasConflict,
        ...(rateLimited ? { runtimeStatus: "cooldown" as const } : {}),
        ...(cooldown
          ? {
              cooldownSec: cooldown.cooldownSec,
              cooldownUntil: cooldown.cooldownUntil,
            }
          : {}),
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : rateLimited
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
      if (event)
        this.#enqueue({
          message: event,
          ctx,
          attempt: 0,
          connectionGeneration: this.#connectionGeneration,
        });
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
          await this.#handleMessage(
            item.message,
            item.ctx,
            item.attempt,
            item.connectionGeneration,
          );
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
      typeof active.messageId === "string" &&
      typeof active.tag === "string" &&
      typeof active.decisionId === "string" &&
      typeof active.kind === "string" &&
      typeof active.version === "number" &&
      typeof active.selectionRevision === "number" &&
      typeof ref.kind === "string" &&
      active.messageId === ref.messageId &&
      active.tag === ref.tag &&
      active.decisionId === ref.decisionId &&
      active.kind === ref.kind &&
      active.version === ref.version &&
      active.stepIndex === ref.stepIndex &&
      active.selectionRevision === ref.selectionRevision,
    );
  }

  #cardLogicalIdentityMatches(
    ref: SlackPersistedCardRef,
    channel?: string,
  ): boolean {
    const active = this.#activeCardRef;
    const context = this.#cardContext;
    return Boolean(
      active &&
      context &&
      (!channel || context.channel === channel) &&
      active.messageId === ref.messageId &&
      active.tag === ref.tag &&
      active.decisionId === ref.decisionId &&
      active.kind === ref.kind &&
      active.version === ref.version &&
      active.stepIndex === ref.stepIndex &&
      context.messageTs === ref.messageId,
    );
  }

  #pendingCardMatchesInteraction(
    pending: PendingCardState | undefined,
    ref: SlackPersistedCardRef,
    parsedStepIndex?: number,
  ): boolean {
    if (
      !pending ||
      pending.decisionId !== ref.decisionId ||
      pending.version !== ref.version ||
      pending.kind !== ref.kind
    )
      return false;
    if (pending.kind === "question") {
      return (
        ref.stepIndex === pending.currentIndex &&
        parsedStepIndex === pending.currentIndex
      );
    }
    return ref.stepIndex === undefined && parsedStepIndex === undefined;
  }

  #pendingRedrawMatches(ref: SlackPersistedCardRef): boolean {
    const redraw = this.#pendingRedraw;
    if (!redraw) return false;
    const matchesOptional = (key: string, expected: unknown): boolean => {
      const value = redraw[key];
      return value === undefined || value === expected;
    };
    const expectedChannel =
      text((ref as unknown as Record<string, unknown>).channel) ||
      this.#cardContext?.channel;
    return (
      text(redraw.messageId) === text(ref.messageId) &&
      typeof redraw.selectionRevision === "number" &&
      redraw.selectionRevision === ref.selectionRevision &&
      matchesOptional("channel", expectedChannel) &&
      matchesOptional("decisionId", ref.decisionId) &&
      matchesOptional("kind", ref.kind) &&
      matchesOptional("version", ref.version) &&
      matchesOptional("stepIndex", ref.stepIndex)
    );
  }

  #enqueueCardUpdate(item: CardUpdateInput): void {
    if (
      item.attempt > MAX_CARD_UPDATE_RETRIES ||
      item.ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    )
      return;
    const previous = this.#cardUpdates.get(item.key);
    previous?.controller.abort();
    const queued: QueuedCardUpdate = {
      ...item,
      id: `${item.key}:${String(++this.#queueSequence)}`,
      controller: new AbortController(),
    };
    this.#cardUpdates.set(item.key, queued);
    this.#cardUpdateQueue.push(queued.id);
    void this.#drainCardUpdates();
  }

  async #drainCardUpdates(): Promise<void> {
    if (this.#drainingCardUpdates) return;
    this.#drainingCardUpdates = true;
    try {
      while (this.#cardUpdateQueue.length) {
        const id = this.#cardUpdateQueue.shift();
        if (!id) continue;
        const item = [...this.#cardUpdates.values()].find(
          (candidate) => candidate.id === id,
        );
        if (!item) continue;
        if (this.#cardUpdates.get(item.key)?.id !== item.id) continue;
        const signal = AbortSignal.any([
          item.ctx.signal,
          item.controller.signal,
        ]);
        await this.#sleepImpl(
          Math.min(5_000, 100 * 2 ** item.attempt),
          signal,
        ).catch(() => undefined);
        if (
          signal.aborted ||
          isNodeAirgapBlockingOutbound() ||
          (!this.#activeCardRef
            ? !item.allowClearedCard
            : !this.#cardIdentityMatches(item.ref))
        ) {
          if (this.#cardUpdates.get(item.key)?.id === item.id)
            this.#cardUpdates.delete(item.key);
          continue;
        }
        try {
          await updateSlackMessage({
            botToken: this.#botToken,
            channel: item.channel,
            ts: item.ts,
            text: item.text,
            blocks: item.blocks,
            fetchImpl: this.#fetchImpl,
            signal,
            baseOriginOverride: this.#baseOriginOverride,
          });
          if (item.clearPendingRedraw) {
            let redrawCleared = false;
            await this.#withInteractionLock(item.key, async () => {
              if (
                !this.#cardIdentityMatches(item.ref) ||
                !this.#pendingRedrawMatches(item.ref)
              )
                return;
              const persisted = await item.ctx
                .onStatus({
                  runtimeStatus: "connected",
                  preserveRuntimeStatus: true,
                  adapterStatePatch: {
                    active_card_ref: this.#activeCardRef,
                    pending_card_redraw: null,
                  },
                })
                .then((result) => result !== false)
                .catch(() => false);
              if (
                persisted &&
                this.#cardIdentityMatches(item.ref) &&
                this.#pendingRedrawMatches(item.ref)
              ) {
                this.#pendingRedraw = undefined;
                redrawCleared = true;
              }
            });
            if (!redrawCleared) continue;
          }
          if (item.allowClearedCard && this.#cardIdentityMatches(item.ref)) {
            this.#activeCardRef = undefined;
            this.#cardContext = undefined;
          }
        } catch {
          const current = this.#cardUpdates.get(item.key);
          if (
            item.controller.signal.aborted ||
            item.ctx.signal.aborted ||
            current !== item
          )
            continue;
          this.#enqueueCardUpdate({
            key: item.key,
            channel: item.channel,
            ts: item.ts,
            text: item.text,
            blocks: item.blocks,
            ref: item.ref,
            ...(item.allowClearedCard ? { allowClearedCard: true } : {}),
            ...(item.clearPendingRedraw ? { clearPendingRedraw: true } : {}),
            ctx: item.ctx,
            attempt: item.attempt + 1,
          });
        } finally {
          if (this.#cardUpdates.get(item.key)?.id === item.id)
            this.#cardUpdates.delete(item.key);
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
    if (this.#deferredInteractive.size >= MAX_DEFERRED_INTERACTIVE) {
      const oldest = this.#deferredInteractive.values().next().value;
      oldest?.controller.abort();
      if (oldest) this.#deferredInteractive.delete(oldest.id);
    }
    const item: DeferredInteractive = {
      id: `interactive:${String(++this.#queueSequence)}`,
      controller: new AbortController(),
      payload,
      ctx,
      attempt,
    };
    this.#deferredInteractive.set(item.id, item);
    const signal = AbortSignal.any([ctx.signal, item.controller.signal]);
    void this.#sleepImpl(Math.min(5_000, 100 * 2 ** attempt), signal)
      .then(() => {
        if (this.#deferredInteractive.get(item.id)?.id !== item.id) return;
        this.#deferredInteractive.delete(item.id);
        if (!signal.aborted && !isNodeAirgapBlockingOutbound())
          void this.#handleInteractive(item.payload, item.ctx, item.attempt);
      })
      .catch(() => {
        if (this.#deferredInteractive.get(item.id)?.id === item.id)
          this.#deferredInteractive.delete(item.id);
      });
  }
  #duplicate(message: SlackMessage): boolean {
    const now = Date.now();
    this.#prune(this.#seenEventIds, now);
    this.#prune(this.#seenMessageKeys, now);
    const eventId = text(message.event_id);
    const messageKey =
      message.channel && message.ts ? `${message.channel}:${message.ts}` : "";
    const keys = [eventId, messageKey].filter(Boolean);
    if (
      keys.some(
        (key) =>
          this.#inFlightMessageKeys.has(key) ||
          this.#seenEventIds.has(key) ||
          this.#seenMessageKeys.has(key),
      )
    )
      return true;
    for (const key of keys) this.#inFlightMessageKeys.add(key);
    return false;
  }

  #completeDuplicate(message: SlackMessage): void {
    const now = Date.now();
    const eventId = text(message.event_id);
    const messageKey =
      message.channel && message.ts ? `${message.channel}:${message.ts}` : "";
    for (const key of [eventId, messageKey].filter(Boolean))
      this.#inFlightMessageKeys.delete(key);
    if (eventId) this.#seenEventIds.set(eventId, now);
    if (messageKey) this.#seenMessageKeys.set(messageKey, now);
  }

  #releaseDuplicate(message: SlackMessage): void {
    const eventId = text(message.event_id);
    const messageKey =
      message.channel && message.ts ? `${message.channel}:${message.ts}` : "";
    for (const key of [eventId, messageKey].filter(Boolean))
      this.#inFlightMessageKeys.delete(key);
  }
  async #handleMessage(
    message: SlackMessage,
    ctx: AdapterRunContext,
    attempt: number,
    connectionGeneration: number,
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
    try {
      if (!this.#remoteUserId) {
        const code = extractSlackPairingCode(text(message.text));
        if (!code || !ctx.onClaimPairing) {
          this.#completeDuplicate(message);
          return;
        }
        const claim = await ctx.onClaimPairing({
          senderExternalId: sender,
          code,
          adapterStatePatch: { remote_user_id: sender },
        });
        if (claim.claimed) {
          this.#remoteUserId = claim.remoteUserId ?? sender;
          const greeting = await this.sendText({
            text: formatChannelPairedGreeting(),
            roomSeq: 0,
            signal: ctx.signal,
            beforeAttempt: ctx.verifyBindingActive,
          });
          const adapterStatePatch: Record<string, unknown> = {
            remote_user_id: this.#remoteUserId,
            ...(greeting.ok ? (greeting.adapterStatePatch ?? {}) : {}),
          };
          const connectionStillCurrent =
            this.#connected &&
            this.#connectionGeneration === connectionGeneration;
          if (!connectionStillCurrent) {
            await ctx.onStatus({
              runtimeStatus: "connected",
              preserveRuntimeStatus: true,
              adapterStatePatch,
            });
          } else {
            const persisted = await ctx
              .onStatus({
                runtimeStatus: "connected",
                errorCode: null,
                cooldownUntil: null,
                conditionalRuntimeClear: true,
                expectedConnectionGeneration: connectionGeneration,
                adapterStatePatch,
              })
              .then((result) => result !== false)
              .catch(() => false);
            if (
              !persisted &&
              (!this.#connected ||
                this.#connectionGeneration !== connectionGeneration)
            ) {
              await ctx.onStatus({
                runtimeStatus: "connected",
                preserveRuntimeStatus: true,
                adapterStatePatch,
              });
            }
          }
        }
        this.#completeDuplicate(message);
        return;
      }
      if (sender !== this.#remoteUserId) {
        this.#completeDuplicate(message);
        return;
      }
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
            if (attempt < 3 && !ctx.signal.aborted) {
              this.#releaseDuplicate(message);
              await this.#sleepImpl(
                Math.min(10_000, 500 * 2 ** attempt),
                ctx.signal,
              ).catch(() => undefined);
              if (!ctx.signal.aborted)
                this.#enqueue({
                  message,
                  ctx,
                  attempt: attempt + 1,
                  connectionGeneration,
                });
              return;
            }
          }
        }
        if (downloaded.length) attachments = downloaded;
      }
      const accepted = await ctx.onInbound({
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
      if (!accepted && attempt < 3 && !ctx.signal.aborted) {
        this.#releaseDuplicate(message);
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({
            message,
            ctx,
            attempt: attempt + 1,
            connectionGeneration,
          });
        return;
      }
      this.#completeDuplicate(message);
    } catch {
      this.#releaseDuplicate(message);
      if (attempt < 3 && !ctx.signal.aborted) {
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({
            message,
            ctx,
            attempt: attempt + 1,
            connectionGeneration,
          });
      } else {
        this.#completeDuplicate(message);
      }
    }
  }

  async #handleCheckboxToggle(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
    active: SlackPersistedCardRef,
    parsed: ReturnType<typeof parseSlackCardAction> & {
      readonly kind: "checkbox_toggle";
      readonly optionIndex: number;
    },
    channel: string,
    callbackMessageId: string,
  ): Promise<void> {
    const currentActive = this.#activeCardRef;
    const currentContext = this.#cardContext;
    const currentPending = this.#pendingCard;
    if (
      !currentActive ||
      !currentContext ||
      currentPending?.kind !== "question" ||
      !this.#cardLogicalIdentityMatches(active, channel) ||
      !this.#pendingCardMatchesInteraction(
        currentPending,
        active,
        parsed.stepIndex,
      ) ||
      parsed.selectionRevision === undefined ||
      parsed.selectionRevision > (currentActive.selectionRevision ?? 0) ||
      currentContext.revision !== currentActive.selectionRevision
    ) {
      if (
        ctx.shouldDeferCardCallback?.(
          buildChannelCallbackDeferralProbe(parsed, callbackMessageId),
        )
      )
        this.#deferInteractive(payload, ctx, attempt + 1);
      return;
    }
    const beforeIdentity = { ...currentActive };
    const nextSelected = new Set(currentContext.selected);
    if (nextSelected.has(parsed.optionIndex))
      nextSelected.delete(parsed.optionIndex);
    else nextSelected.add(parsed.optionIndex);
    const nextRevision = (currentActive.selectionRevision ?? 0) + 1;
    const nextRef: SlackPersistedCardRef = {
      ...currentActive,
      selectedCheckboxes: [...nextSelected].sort((a, b) => a - b),
      selectionRevision: nextRevision,
    };
    const persisted = await ctx
      .onStatus({
        runtimeStatus: "connected",
        preserveRuntimeStatus: true,
        adapterStatePatch: {
          active_card_ref: nextRef,
          pending_card_redraw: {
            messageId: nextRef.messageId,
            channel,
            decisionId: nextRef.decisionId,
            kind: nextRef.kind,
            version: nextRef.version,
            stepIndex: nextRef.stepIndex,
            selectionRevision: nextRevision,
          },
        },
      })
      .then((result) => result === true)
      .catch(() => false);
    if (!persisted) {
      this.#deferInteractive(payload, ctx, attempt + 1);
      return;
    }
    if (
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      !this.#cardIdentityMatches(beforeIdentity) ||
      !this.#pendingCardMatchesInteraction(
        this.#pendingCard,
        beforeIdentity,
        parsed.stepIndex,
      )
    )
      return;
    this.#cardContext = {
      messageTs: beforeIdentity.messageId ?? callbackMessageId,
      channel,
      selected: nextSelected,
      revision: nextRevision,
    };
    this.#activeCardRef = nextRef;
    this.#pendingRedraw = {
      messageId: nextRef.messageId,
      channel,
      selectionRevision: nextRevision,
    };
    this.#enqueueCardUpdate({
      key: `${channel}:${callbackMessageId}`,
      channel,
      ts: callbackMessageId,
      text:
        currentPending.questions[currentPending.currentIndex]?.prompt ??
        currentPending.title,
      blocks: buildSlackCardBlocks(currentPending, nextSelected, nextRevision),
      ref: nextRef,
      clearPendingRedraw: true,
      ctx,
      attempt: 0,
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
    const channelFromCallback = text(nested(payload, "channel", "id"));
    this.#hydrateCardContext(channelFromCallback);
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
      !active.kind ||
      active.kind !== pending.kind ||
      parsed.version !== active.version ||
      (pending.kind === "approval") !== (parsed.kind === "approval") ||
      (pending.kind === "question" &&
        parsed.kind !== "approval" &&
        parsed.stepIndex !== active.stepIndex) ||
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
          (parsed.optionIndex < 0 ||
            parsed.optionIndex >= question.options.length))
      )
        return;
      if (
        (parsed.kind === "checkbox_toggle" ||
          parsed.kind === "checkbox_submit") &&
        (parsed.selectionRevision === undefined ||
          parsed.selectionRevision > (active.selectionRevision ?? 0) ||
          parsed.selectionRevision > (this.#cardContext?.revision ?? 0))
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
      await this.#withInteractionLock(`${channel}:${callbackMessageId}`, () =>
        this.#handleCheckboxToggle(
          payload,
          ctx,
          attempt,
          active,
          parsed,
          channel,
          callbackMessageId,
        ),
      );
      return;
    }
    if (!ctx.onCardAction) return;
    const onCardAction = ctx.onCardAction;
    await this.#withInteractionLock(
      `${channel}:${callbackMessageId}`,
      async () => {
        const currentActive = this.#activeCardRef;
        const currentPending = this.#pendingCard;
        if (
          !currentActive ||
          !currentPending ||
          !this.#cardLogicalIdentityMatches(active, channel) ||
          !this.#pendingCardMatchesInteraction(
            currentPending,
            active,
            parsed.kind === "approval" ? undefined : parsed.stepIndex,
          ) ||
          (parsed.kind === "checkbox_submit" &&
            (parsed.selectionRevision === undefined ||
              parsed.selectionRevision >
                (currentActive.selectionRevision ?? 0))) ||
          currentActive.selectionRevision !== (this.#cardContext?.revision ?? 0)
        )
          return;
        const preSubmitRef = { ...currentActive };
        const preSubmitPending = currentPending;
        const preSubmitGeneration = this.#cardGeneration;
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
        const result = await onCardAction({
          externalId: [
            text(nested(action, "action_ts")) ||
              text(payload.envelope_id) ||
              text(payload.trigger_id) ||
              "slack-action",
            callbackMessageId || "message",
            parsed.kind === "approval" ? "approval" : String(parsed.stepIndex),
            text(action.action_id) || text(action.value) || "action",
          ].join(":"),
          senderExternalId: userId,
          decisionId: preSubmitPending.decisionId,
          expectedVersion: parsed.version,
          ...(parsed.kind !== "approval"
            ? { stepIndex: parsed.stepIndex }
            : {}),
          answerText,
          signal: ctx.signal,
        });
        if (result === "deferred" || result === "error") {
          this.#deferInteractive(payload, ctx, attempt + 1);
          return;
        }
        if (result !== "submitted") return;
        const activeSubmitTarget =
          this.#cardGeneration === preSubmitGeneration &&
          this.#pendingCardMatchesInteraction(
            this.#pendingCard,
            preSubmitRef,
            parsed.kind === "approval" ? undefined : parsed.stepIndex,
          ) &&
          this.#cardIdentityMatches(preSubmitRef);
        const productionAlreadyCleared =
          this.#pendingCard === undefined &&
          (this.#activeCardRef === undefined ||
            this.#cardIdentityMatches(preSubmitRef));
        if (!activeSubmitTarget && !productionAlreadyCleared) return;
        this.#enqueueCardUpdate({
          key: `${channel}:${callbackMessageId}`,
          channel,
          ts: callbackMessageId,
          text: `${preSubmitPending.title}\n\nSubmitted`,
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `${preSubmitPending.title}\n\n_Sent_`,
              },
            },
          ],
          ref: preSubmitRef,
          allowClearedCard: true,
          ctx,
          attempt: 0,
        });
        if (activeSubmitTarget) {
          this.#pendingCard = undefined;
          this.#cardGeneration++;
        }
      },
    );
  }
}

export { testSlackConnection };
