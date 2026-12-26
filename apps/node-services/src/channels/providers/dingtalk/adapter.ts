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
  buildDingTalkInteractiveCard,
  buildDingTalkSampleMarkdownCard,
  dingTalkCardDecisionTag,
  extractDingTalkActionData,
  parseDingTalkCardAction,
  type DingTalkPersistedCardRef,
} from "./cards.js";
import {
  extractDingTalkPairingCode,
  splitDingTalkPlainText,
  splitDingTalkText,
} from "./markdown.js";
import {
  postDingTalkCard,
  postDingTalkMessage,
  sendDingTalkOutboundMedia,
} from "./rest.js";
import {
  scheduleDingTalkCardRedraw,
  type DingTalkCardContext,
  type DingTalkCardUpdateEntry,
} from "./card-queue.js";
import {
  dingTalkMediaDescriptor,
  downloadDingTalkInboundMedia,
  type DingTalkInboundMedia,
} from "./inbound-media.js";
import { dingTalkMessageText } from "./message-text.js";
import {
  DingTalkStreamClient,
  type DingTalkWebSocketFactory,
} from "./stream-client.js";
import {
  DINGTALK_CAPABILITIES,
  DINGTALK_MAX_DEDUP_ENTRIES,
  DINGTALK_MAX_DEDUP_TTL_MS,
  DINGTALK_MAX_INBOUND_QUEUE,
  DINGTALK_MAX_TEXT_CHARS,
  DingTalkApiError,
  DingTalkPermanentError,
  sanitizeDingTalkMessage,
  type DingTalkMessage,
  type DingTalkStreamFrame,
} from "./protocol.js";
import {
  callbackConversationType,
  cardCallbackInstanceId,
  matchesDingTalkCardIdentity,
  withDingTalkCardLock,
} from "./adapter-helpers.js";
import { DingTalkDeferredCardQueue } from "./deferred-card.js";

export interface DingTalkAdapterOptions {
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly cardTemplateId?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: DingTalkWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly baseOriginOverride?: string;
}

interface QueueItem {
  readonly message: DingTalkMessage;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
  readonly outerMessageId?: string;
  readonly outerEventId?: string;
  readonly fallbackKey: string;
}
function text(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number"
      ? String(value)
      : "";
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function nested(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    current = record(current)[key];
  }
  return current;
}
function frameMessage(frame: DingTalkStreamFrame): DingTalkMessage | undefined {
  const raw = frame.data;
  if (typeof raw === "string") {
    try {
      return record(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  if (raw && typeof raw === "object") return raw as DingTalkMessage;
  return undefined;
}
/** DingTalk Stream personal DM adapter with strict owner and conversation checks. */
export class DingTalkAdapter implements ChannelAdapter {
  readonly provider = "dingtalk" as const;
  readonly capabilities = DINGTALK_CAPABILITIES;
  readonly #bindingId: string;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #cardTemplateId: string | undefined;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #baseOriginOverride: string | undefined;
  readonly #webSocketFactory: DingTalkWebSocketFactory | undefined;
  readonly #completed = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  readonly #queue: QueueItem[] = [];
  readonly #quoteCache = new Map<string, string>();
  readonly #cardUpdateQueue = new Map<string, DingTalkCardUpdateEntry>();
  readonly #cardLocks = new Map<string, Promise<void>>();
  readonly #deferredCardReceipts = new Map<
    string,
    { readonly key: string; readonly ref: DingTalkPersistedCardRef }
  >();
  readonly #cardCallbackIds = new Set<string>();
  readonly #deferredCardCallbacks: DingTalkDeferredCardQueue;
  #remoteUserId: string | undefined;
  #accessToken: string | undefined;
  #accessTokenExpiresAtMs: number | undefined;
  #cooldownUntilMs: number;
  #client: DingTalkStreamClient | undefined;
  #runSignal: AbortSignal | undefined;
  #runContext: AdapterRunContext | undefined;
  #pendingCard: PendingCardState | undefined;
  #activeCardRef: DingTalkPersistedCardRef | undefined;
  #cardContext: DingTalkCardContext | undefined;
  #pendingRedraw: Record<string, unknown> | undefined;
  #draining = false;
  #connectionGeneration = 0;

  #clearAccessToken(): void {
    this.#accessToken = undefined;
    this.#accessTokenExpiresAtMs = undefined;
  }

  constructor(options: DingTalkAdapterOptions) {
    if (!options.clientId.trim() || !options.clientSecret.trim())
      throw new Error("Invalid DingTalk credentials");
    this.#bindingId = options.bindingId;
    this.#clientId = options.clientId.trim();
    this.#clientSecret = options.clientSecret.trim();
    this.#cardTemplateId = options.cardTemplateId?.trim() || undefined;
    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#baseOriginOverride = options.baseOriginOverride;
    this.#webSocketFactory = options.webSocketFactory;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;
    this.#deferredCardCallbacks = new DingTalkDeferredCardQueue({
      isBlocked: isNodeAirgapBlockingOutbound,
      sleepImpl: this.#sleepImpl,
      replay: (message, frame, ctx, attempt) => {
        void this.#handleCardCallback(message, frame, ctx, attempt);
      },
    });
    this.#pendingCard =
      options.initialPendingCard ??
      parsePendingCardState(record(options.initialState?.pending_card));
    this.syncAdapterCardState(options.initialState);
  }
  splitText(markdown: string): readonly string[] {
    return splitDingTalkText(markdown, DINGTALK_MAX_TEXT_CHARS);
  }
  splitPlainText(value: string): readonly string[] {
    return splitDingTalkPlainText(value, DINGTALK_MAX_TEXT_CHARS);
  }
  canSend(): SendPreflight {
    if (isNodeAirgapBlockingOutbound())
      return { ok: false, errorCode: "AIRGAP_BLOCKED", runtimeStatus: "error" };
    if (this.#cooldownUntilMs > Date.now())
      return {
        ok: false,
        errorCode: "DINGTALK_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil((this.#cooldownUntilMs - Date.now()) / 1000),
      };
    if (!this.#remoteUserId)
      return { ok: false, errorCode: "DINGTALK_NOT_PAIRED" };
    return { ok: true };
  }
  getConnectionGeneration(): number {
    return this.#connectionGeneration;
  }
  syncRateLimitUntil(untilMs: number): void {
    this.#cooldownUntilMs = Math.max(this.#cooldownUntilMs, untilMs);
  }
  syncAdapterCardState(state: Record<string, unknown> | undefined): void {
    const ref = record(state?.active_card_ref);
    this.#activeCardRef =
      typeof ref.decisionId === "string"
        ? ({
            ...ref,
            tag: dingTalkCardDecisionTag(ref.decisionId),
          } as unknown as DingTalkPersistedCardRef)
        : undefined;
    const redraw = record(state?.pending_card_redraw);
    this.#pendingRedraw = Object.keys(redraw).length ? redraw : undefined;
    const instanceId = text(this.#activeCardRef?.messageId);
    if (instanceId)
      this.#cardContext = {
        instanceId,
        selected: new Set(
          Array.isArray(ref.selectedCheckboxes)
            ? ref.selectedCheckboxes.filter(
                (v): v is number => typeof v === "number",
              )
            : [],
        ),
        revision:
          typeof ref.selectionRevision === "number" ? ref.selectionRevision : 0,
      };
    if (this.#runContext) {
      this.#schedulePendingRedraw(this.#runContext);
      if (this.#pendingCard && this.#activeCardRef)
        this.#deferredCardCallbacks.drain();
    }
  }
  syncPendingCard(card: PendingCardState | undefined): void {
    this.#pendingCard = card;
    if (card) {
      const key = this.#cardKey(card);
      const receipt = this.#deferredCardReceipts.get(key);
      if (receipt) {
        this.#activeCardRef = receipt.ref;
        this.#cardContext = {
          instanceId: text(receipt.ref.messageId),
          selected: new Set(receipt.ref.selectedCheckboxes ?? []),
          revision: receipt.ref.selectionRevision ?? 0,
        };
        this.#deferredCardReceipts.delete(key);
      }
      if (this.#runContext) this.#schedulePendingRedraw(this.#runContext);
      if (this.#pendingCard && this.#activeCardRef)
        this.#deferredCardCallbacks.drain();
    }
    if (!card) {
      this.#activeCardRef = undefined;
      this.#cardContext = undefined;
      this.#pendingRedraw = undefined;
      this.#deferredCardReceipts.clear();
      this.#abortDeferredCardCallbacks();
      for (const entry of this.#cardUpdateQueue.values())
        entry.controller.abort();
      this.#cardUpdateQueue.clear();
    }
  }
  #cardKey(card: PendingCardState): string {
    return `${card.decisionId}:${card.version}:${card.kind}:${card.kind === "question" ? card.currentIndex : 0}`;
  }
  #schedulePendingRedraw(ctx: AdapterRunContext): void {
    scheduleDingTalkCardRedraw({
      ctx,
      getPendingCard: () => this.#pendingCard,
      getActiveCardRef: () => this.#activeCardRef,
      getPendingRedraw: () => this.#pendingRedraw,
      getCardContext: () => this.#cardContext,
      setPendingRedraw: (value) => {
        this.#pendingRedraw = value;
      },
      cardUpdateQueue: this.#cardUpdateQueue,
      requireToken: () => this.#requireToken(),
      bindingId: this.#bindingId,
      clientSecret: this.#clientSecret,
      fetchImpl: this.#fetchImpl,
      baseOriginOverride: this.#baseOriginOverride,
      sleepImpl: this.#sleepImpl,
      logger: this.#logger,
    });
  }
  getPendingCardStatePatch(
    card: PendingCardState,
  ): Record<string, unknown> | undefined {
    if (!this.#cardContext) return undefined;
    const ref = {
      tag: dingTalkCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      messageId: this.#cardContext.instanceId,
      ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
      selectedCheckboxes: [...this.#cardContext.selected],
      selectionRevision: this.#cardContext.revision,
    };
    this.#activeCardRef = ref;
    return { active_card_ref: ref };
  }
  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    if (!externalId || !teamHubMessageId) return undefined;
    this.#quoteCache.set(externalId, teamHubMessageId);
    while (this.#quoteCache.size > DINGTALK_MAX_DEDUP_ENTRIES)
      this.#quoteCache.delete(this.#quoteCache.keys().next().value as string);
    return {
      quote_cache: [...this.#quoteCache].map(([id, messageId]) => ({
        id,
        messageId,
      })),
    };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    this.#runSignal = ctx.signal;
    const airgap = new AbortController();
    const signal = AbortSignal.any([ctx.signal, airgap.signal]);
    const off = onNodeAirgapChange((enabled) => {
      if (enabled) {
        this.#clearAccessToken();
        this.#abortDeferredCardCallbacks();
        this.#client?.close();
        airgap.abort(
          new AirgapBlockedError(
            "Air-Gapped Mode is active: DingTalk adapter stopped.",
          ),
        );
      }
    });
    this.#client = new DingTalkStreamClient({
      bindingId: this.#bindingId,
      clientId: this.#clientId,
      clientSecret: this.#clientSecret,
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      ...(this.#webSocketFactory
        ? { webSocketFactory: this.#webSocketFactory }
        : {}),
      sleepImpl: this.#sleepImpl,
      ...(this.#baseOriginOverride
        ? { baseOriginOverride: this.#baseOriginOverride }
        : {}),
      onAccessToken: (token, expiresAtMs) => {
        this.#accessToken = token;
        this.#accessTokenExpiresAtMs = expiresAtMs;
        if (this.#runContext) {
          this.#schedulePendingRedraw(this.#runContext);
          if (this.#pendingCard && this.#activeCardRef)
            this.#deferredCardCallbacks.drain();
        }
      },
      onDisconnected: () => this.#clearAccessToken(),
      onConnected: () => {
        this.#connectionGeneration++;
        void ctx.onStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
        });
      },
      onFrame: (frame) => this.#onFrame(frame, ctx),
      onFatalError: async (error) => {
        this.#clearAccessToken();
        await ctx.onStatus({
          runtimeStatus: "auth_expired",
          errorCode: error.errorCode,
        });
        this.#logger.log("warn", "channels.dingtalk_permanent_error", {
          binding_id: this.#bindingId,
          error_code: error.errorCode,
        });
      },
    });
    try {
      this.#clearAccessToken();
      this.#runContext = ctx;
      await this.#client.start(signal);
    } finally {
      this.#clearAccessToken();
      off();
      this.#client.close();
      this.#client = undefined;
      this.#runSignal = undefined;
      this.#runContext = undefined;
      this.#abortDeferredCardCallbacks();
      this.#queue.length = 0;
      for (const entry of this.#cardUpdateQueue.values())
        entry.controller.abort();
      this.#cardUpdateQueue.clear();
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const blocked = this.canSend();
    if (!blocked.ok)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: blocked.errorCode,
      };
    try {
      const token = this.#requireToken();
      let last: string | undefined;
      for (const chunk of this.splitText(message.text)) {
        const result = await postDingTalkMessage({
          accessToken: token,
          clientId: this.#clientId,
          userId: this.#remoteUserId!,
          text: chunk,
          knownSecrets: [this.#clientSecret, token],
          fetchImpl: this.#fetchImpl,
          signal: message.signal,
          baseOriginOverride: this.#baseOriginOverride,
          beforeAttempt: message.beforeAttempt,
          beforePhysicalSend: message.beforePhysicalSend,
          disarmPhysicalSend: message.disarmPhysicalSend,
        });
        last = result.messageId ?? last;
      }
      return { ok: true, ...(last ? { sentMessageId: last } : {}) };
    } catch (error) {
      return this.#mapError(error);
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
      const token = this.#requireToken();
      const payload = this.#cardTemplateId
        ? buildDingTalkInteractiveCard(card.state)
        : buildDingTalkSampleMarkdownCard(card.state);
      if (this.#cardTemplateId) {
        payload.cardTemplateId = this.#cardTemplateId;
        const result = await postDingTalkCard({
          accessToken: token,
          clientId: this.#clientId,
          userId: this.#remoteUserId!,
          cardTemplateId: this.#cardTemplateId,
          card: payload,
          fetchImpl: this.#fetchImpl,
          signal: card.signal,
          baseOriginOverride: this.#baseOriginOverride,
          beforeAttempt: card.beforeAttempt,
          beforePhysicalSend: card.beforePhysicalSend,
          disarmPhysicalSend: card.disarmPhysicalSend,
          knownSecrets: [this.#clientSecret, token],
        });
        if (!result.instanceId) return { ok: true };
        const ref = this.#newCardRef(card.state, result.instanceId);
        const adapterStatePatch = { active_card_ref: ref };
        if (card.deferActivation) {
          const key = this.#cardKey(card.state);
          this.#deferredCardReceipts.set(key, { key, ref });
          while (this.#deferredCardReceipts.size > 16)
            this.#deferredCardReceipts.delete(
              this.#deferredCardReceipts.keys().next().value as string,
            );
        } else {
          this.#activeCardRef = ref;
          this.#cardContext = {
            instanceId: result.instanceId,
            selected: new Set(),
            revision: 0,
          };
        }
        return {
          ok: true,
          sentMessageId: result.instanceId,
          adapterStatePatch,
        };
      }
      const markdown = text(nested(payload, "sampleMarkdown", "text"));
      const result = await postDingTalkMessage({
        accessToken: token,
        clientId: this.#clientId,
        userId: this.#remoteUserId!,
        text: markdown,
        fetchImpl: this.#fetchImpl,
        signal: card.signal,
        baseOriginOverride: this.#baseOriginOverride,
        beforeAttempt: card.beforeAttempt,
        beforePhysicalSend: card.beforePhysicalSend,
        disarmPhysicalSend: card.disarmPhysicalSend,
        knownSecrets: [this.#clientSecret, token],
      });
      return {
        ok: true,
        ...(result.messageId ? { sentMessageId: result.messageId } : {}),
      };
    } catch (error) {
      return this.#mapError(error);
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
      const token = this.#requireToken();
      const result = await sendDingTalkOutboundMedia({
        accessToken: token,
        clientId: this.#clientId,
        userId: this.#remoteUserId!,
        bytes: media.bytes,
        filename: media.filename,
        mediaType: media.mediaType,
        fetchImpl: this.#fetchImpl,
        signal: media.signal,
        baseOriginOverride: this.#baseOriginOverride,
        beforeAttempt: media.beforeAttempt,
        beforePhysicalSend: media.beforePhysicalSend,
        disarmPhysicalSend: media.disarmPhysicalSend,
        knownSecrets: [this.#clientSecret, token],
      });
      return result;
    } catch (error) {
      return this.#mapError(error);
    }
  }
  #requireToken(): string {
    if (
      !this.#accessToken ||
      !this.#accessTokenExpiresAtMs ||
      Date.now() >= this.#accessTokenExpiresAtMs
    ) {
      this.#clearAccessToken();
      throw new DingTalkPermanentError(
        "DINGTALK_NOT_CONNECTED",
        "DingTalk Stream is not connected yet.",
      );
    }
    return this.#accessToken;
  }
  #newCardRef(
    card: PendingCardState,
    instanceId: string,
  ): DingTalkPersistedCardRef {
    return {
      tag: dingTalkCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      messageId: instanceId,
      ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
      selectedCheckboxes: [],
      selectionRevision: 0,
    };
  }
  #mapError(error: unknown): SendOutcome {
    if (error instanceof DingTalkApiError) {
      if (error.retryAfterSec !== undefined)
        this.#cooldownUntilMs = Date.now() + error.retryAfterSec * 1000;
      const permanentRejection =
        !error.intentCasConflict &&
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
          !error.intentCasConflict &&
          !error.ambiguousDelivery &&
          (error.httpStatus === 408 ||
            error.httpStatus === 429 ||
            error.httpStatus >= 500 ||
            error.httpStatus === 0),
        ...(permanentRejection ? { permanentRejection: true } : {}),
        confirmedNotSent: error.intentCasConflict
          ? false
          : error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        intentCasConflict: error.intentCasConflict,
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : error.httpStatus === 429
            ? "DINGTALK_RATE_LIMITED"
            : "DINGTALK_SEND_FAILED",
      };
    }
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode:
        error instanceof DingTalkPermanentError
          ? error.errorCode
          : "DINGTALK_SEND_FAILED",
    };
  }

  #onFrame(frame: DingTalkStreamFrame, ctx: AdapterRunContext): void {
    const message = frameMessage(frame);
    if (!message) return;
    if (frame.topic?.includes("card")) {
      void this.#handleCardCallback(message, frame, ctx);
      return;
    }
    if (frame.type === "CALLBACK" || frame.topic?.includes("im/bot/messages")) {
      const sender = text(message.senderStaffId) || text(message.senderId);
      const fallbackKey = [
        sender,
        dingTalkMessageText(message),
        text(message.createTime) || text(message.timestamp) || "",
      ].join("|");
      this.#enqueue({
        message,
        ctx,
        attempt: 0,
        outerMessageId: text(frame.messageId) || undefined,
        outerEventId: text(frame.eventId) || undefined,
        fallbackKey,
      });
      return;
    }
  }

  #abortDeferredCardCallbacks(): void {
    this.#deferredCardCallbacks.clear();
  }

  #deferCardCallback(
    message: DingTalkMessage,
    frame: DingTalkStreamFrame,
    ctx: AdapterRunContext,
    key: string,
    attempt: number,
  ): void {
    this.#deferredCardCallbacks.enqueue({
      message,
      frame,
      ctx,
      key,
      attempt,
    });
  }

  #enqueue(item: QueueItem): void {
    if (this.#queue.length >= DINGTALK_MAX_INBOUND_QUEUE) this.#queue.shift();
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
        if (!item) continue;
        try {
          await this.#handleMessage(item);
        } catch (error) {
          this.#logger.log("warn", "channels.dingtalk_inbound_failed", {
            binding_id: this.#bindingId,
            error_code:
              error instanceof DingTalkApiError
                ? (error.dingTalkCode ?? error.name)
                : error instanceof Error
                  ? error.name
                  : "unknown",
            error_message: sanitizeDingTalkMessage(
              error instanceof Error
                ? error.message
                : "DingTalk inbound delivery failed.",
              [this.#clientSecret, this.#accessToken ?? ""],
            ),
          });
        }
      }
    } finally {
      this.#draining = false;
    }
  }
  #keys(item: QueueItem): string[] {
    const values = [
      item.outerMessageId,
      item.outerEventId,
      text(item.message.messageId),
      text(item.message.msgId),
      text(item.message.eventId),
    ].filter(Boolean) as string[];
    if (!values.length) values.push(`fallback:${item.fallbackKey}`);
    return values.map((value) => `dingtalk:${value}`);
  }
  #duplicate(item: QueueItem): boolean {
    const now = Date.now();
    for (const [key, at] of this.#completed)
      if (now - at > DINGTALK_MAX_DEDUP_TTL_MS) this.#completed.delete(key);
    const keys = this.#keys(item);
    if (keys.some((key) => this.#inFlight.has(key) || this.#completed.has(key)))
      return true;
    keys.forEach((key) => this.#inFlight.add(key));
    return false;
  }
  #complete(item: QueueItem): void {
    const now = Date.now();
    const keys = this.#keys(item);
    keys.forEach((key) => {
      this.#inFlight.delete(key);
      this.#completed.set(key, now);
    });
    while (this.#completed.size > DINGTALK_MAX_DEDUP_ENTRIES)
      this.#completed.delete(this.#completed.keys().next().value as string);
  }
  async #handleMessage(item: QueueItem): Promise<void> {
    const { message, ctx, attempt } = item;
    if (message.conversationType !== "1") return;
    const sender = text(message.senderStaffId) || text(message.senderId);
    if (!sender || this.#duplicate(item)) return;
    const externalId =
      text(message.messageId) ||
      text(message.msgId) ||
      text(message.eventId) ||
      `${sender}:${Date.now()}`;
    try {
      const body = dingTalkMessageText(message);
      if (!this.#remoteUserId) {
        const code = extractDingTalkPairingCode(body);
        if (code && ctx.onClaimPairing) {
          const claim = await ctx.onClaimPairing({
            senderExternalId: sender,
            code,
            remoteDisplayName: text(message.senderNick),
            adapterStatePatch: { remote_user_id: sender },
          });
          if (claim.claimed) {
            this.#remoteUserId = claim.remoteUserId ?? sender;
            const greeting = await this.sendText({
              text: formatChannelPairedGreeting(),
              roomSeq: 0,
              signal: ctx.signal,
              beforeAttempt: ctx.verifyBindingActive,
              beforePhysicalSend: ctx.verifyBindingActive,
            });
            await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
              adapterStatePatch: {
                remote_user_id: this.#remoteUserId,
                ...(greeting.ok ? (greeting.adapterStatePatch ?? {}) : {}),
              },
            });
          }
        }
        this.#complete(item);
        return;
      }
      if (sender !== this.#remoteUserId) {
        this.#complete(item);
        return;
      }
      const quote = Boolean(
        message.isReply ||
        message.quoteMessageId ||
        record(message.quote).msgId,
      );
      const media = dingTalkMediaDescriptor(message);
      const attachments: InboundChannelMessage["attachments"] = media
        ? await this.#downloadMedia(media, ctx, attempt)
        : undefined;
      const accepted = await ctx.onInbound({
        externalId,
        senderExternalId: sender,
        text: body,
        ...(attachments ? { attachments } : {}),
        ...(media ? { hasMedia: true, allowTextDecisionReply: false } : {}),
        ...(quote
          ? {
              hasQuoteReference: true,
              replyToExternalId: text(message.quoteMessageId) || undefined,
            }
          : {}),
        receivedAtMs: Date.now(),
      });
      if (!accepted && attempt < 3 && !ctx.signal.aborted) {
        for (const key of this.#keys(item)) this.#inFlight.delete(key);
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({ ...item, attempt: attempt + 1 });
        return;
      }
      this.#complete(item);
    } catch {
      for (const key of this.#keys(item)) this.#inFlight.delete(key);
      if (attempt < 3 && !ctx.signal.aborted) {
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({ ...item, attempt: attempt + 1 });
      } else this.#complete(item);
    }
  }
  async #downloadMedia(
    media: DingTalkInboundMedia,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<NonNullable<InboundChannelMessage["attachments"]>> {
    return downloadDingTalkInboundMedia({
      media,
      accessToken: this.#requireToken(),
      clientSecret: this.#clientSecret,
      fetchImpl: this.#fetchImpl,
      signal: ctx.signal,
      attempt,
    });
  }

  async #handleCardCallback(
    message: DingTalkMessage,
    frame: DingTalkStreamFrame,
    ctx: AdapterRunContext,
    attempt = 0,
  ): Promise<void> {
    if (
      !callbackConversationType(
        text(message.conversationType),
        text(nested(message.data, "conversationType")),
        text(nested(frame.data, "conversationType")),
      )
    )
      return;
    const raw = extractDingTalkActionData(
      message.data ?? message.content ?? frame.data,
    );
    const parsed = parseDingTalkCardAction(raw);
    if (!parsed || !ctx.onCardAction || !this.#remoteUserId) return;
    const onCardAction = ctx.onCardAction;
    const sender = text(message.senderStaffId) || text(message.senderId);
    if (sender !== this.#remoteUserId) return;
    const callbackId =
      text(frame.eventId) ||
      text(frame.messageId) ||
      text(message.messageId) ||
      `card:${Date.now()}`;
    const callbackMessageId = cardCallbackInstanceId(
      message,
      message.data,
      frame.data,
      text,
    );
    const cardKey = this.#pendingCard
      ? this.#cardKey(this.#pendingCard)
      : `${parsed.tag}:${parsed.version}:${parsed.kind === "approval" ? 0 : parsed.stepIndex}`;
    await withDingTalkCardLock(this.#cardLocks, cardKey, async () => {
      const pending = this.#pendingCard;
      const ref = this.#activeCardRef;
      if (
        !pending ||
        !ref ||
        !matchesDingTalkCardIdentity(
          parsed,
          ref,
          pending,
          callbackMessageId,
          text,
        )
      ) {
        const shouldDefer = await Promise.resolve(
          ctx.shouldDeferCardCallback?.(
            buildChannelCallbackDeferralProbe(parsed, callbackId),
          ),
        );
        if (shouldDefer)
          this.#deferCardCallback(message, frame, ctx, callbackId, attempt + 1);
        return;
      }
      if (this.#cardCallbackIds.has(callbackId)) return;
      this.#cardCallbackIds.add(callbackId);
      while (this.#cardCallbackIds.size > DINGTALK_MAX_DEDUP_ENTRIES)
        this.#cardCallbackIds.delete(
          this.#cardCallbackIds.values().next().value as string,
        );
      if (
        (parsed.kind === "checkbox_toggle" ||
          parsed.kind === "checkbox_submit") &&
        (parsed.selectionRevision ?? 0) > (this.#cardContext?.revision ?? 0)
      )
        return;
      if (parsed.kind === "checkbox_toggle" && this.#cardContext) {
        const selected = new Set(this.#cardContext.selected);
        if (selected.has(parsed.optionIndex))
          selected.delete(parsed.optionIndex);
        else selected.add(parsed.optionIndex);
        const nextRevision = this.#cardContext.revision + 1;
        const nextRef: DingTalkPersistedCardRef = {
          ...ref,
          selectedCheckboxes: [...selected],
          selectionRevision: nextRevision,
        };
        const nextRedraw = {
          tag: ref.tag,
          messageId: this.#cardContext.instanceId,
          decisionId: pending.decisionId,
          kind: pending.kind,
          version: pending.version,
          stepIndex: parsed.stepIndex,
          selectionRevision: nextRevision,
        };
        const saved = await ctx.onStatus({
          runtimeStatus: "connected",
          adapterStatePatch: {
            active_card_ref: nextRef,
            pending_card_redraw: nextRedraw,
          },
        });
        if (saved !== true) {
          this.#cardCallbackIds.delete(callbackId);
          return;
        }
        this.#cardContext = {
          ...this.#cardContext,
          selected,
          revision: nextRevision,
        };
        this.#activeCardRef = nextRef;
        this.#pendingRedraw = nextRedraw;
        this.#schedulePendingRedraw(ctx);
        return;
      }
      if (
        !matchesDingTalkCardIdentity(
          parsed,
          this.#activeCardRef,
          pending,
          callbackMessageId,
          text,
        )
      ) {
        this.#cardCallbackIds.delete(callbackId);
        const shouldDefer = await Promise.resolve(
          ctx.shouldDeferCardCallback?.(
            buildChannelCallbackDeferralProbe(parsed, callbackId),
          ),
        );
        if (shouldDefer)
          this.#deferCardCallback(message, frame, ctx, callbackId, attempt + 1);
        return;
      }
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
      await onCardAction({
        externalId: callbackId,
        senderExternalId: sender,
        decisionId: pending.decisionId,
        expectedVersion: parsed.version,
        ...(parsed.kind === "approval" ? {} : { stepIndex: parsed.stepIndex }),
        answerText,
        signal: ctx.signal,
      });
    });
  }
}
