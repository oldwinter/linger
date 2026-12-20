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
  downloadDingTalkAttachment,
  postDingTalkCard,
  postDingTalkMessage,
  sendDingTalkOutboundMedia,
  updateDingTalkCard,
} from "./rest.js";
import {
  DingTalkStreamClient,
  type DingTalkWebSocketFactory,
} from "./stream-client.js";
import {
  DINGTALK_CAPABILITIES,
  DINGTALK_MAX_DEDUP_ENTRIES,
  DINGTALK_MAX_DEDUP_TTL_MS,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_MAX_INBOUND_QUEUE,
  DINGTALK_MAX_TEXT_CHARS,
  DingTalkApiError,
  DingTalkPermanentError,
  type DingTalkMessage,
  type DingTalkStreamFrame,
} from "./protocol.js";
import {
  callbackConversationType,
  cardCallbackInstanceId,
  matchesDingTalkCardIdentity,
  withDingTalkCardLock,
} from "./adapter-helpers.js";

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
}
interface CardContext {
  readonly instanceId: string;
  readonly selected: Set<number>;
  readonly revision: number;
}
interface CardUpdateEntry {
  readonly controller: AbortController;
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
function messageText(message: DingTalkMessage): string {
  const direct = message.text ?? message.content;
  if (typeof direct === "string") {
    try {
      const parsed: unknown = JSON.parse(direct);
      return text(record(parsed).content ?? record(parsed).text) || direct;
    } catch {
      return direct;
    }
  }
  if (direct && typeof direct === "object")
    return text(record(direct).content ?? record(direct).text);
  return text(message.msg ?? message.message);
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
  readonly #cardUpdateQueue = new Map<string, CardUpdateEntry>();
  readonly #cardLocks = new Map<string, Promise<void>>();
  readonly #deferredCardReceipts = new Map<
    string,
    { readonly key: string; readonly ref: DingTalkPersistedCardRef }
  >();
  readonly #cardCallbackIds = new Set<string>();
  #remoteUserId: string | undefined;
  #accessToken: string | undefined;
  #cooldownUntilMs: number;
  #client: DingTalkStreamClient | undefined;
  #runSignal: AbortSignal | undefined;
  #runContext: AdapterRunContext | undefined;
  #pendingCard: PendingCardState | undefined;
  #activeCardRef: DingTalkPersistedCardRef | undefined;
  #cardContext: CardContext | undefined;
  #pendingRedraw: Record<string, unknown> | undefined;
  #draining = false;
  #connectionGeneration = 0;

  #clearAccessToken(): void {
    this.#accessToken = undefined;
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
    if (this.#runContext) this.#schedulePendingRedraw(this.#runContext);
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
    }
    if (!card) {
      this.#activeCardRef = undefined;
      this.#cardContext = undefined;
      this.#pendingRedraw = undefined;
      this.#deferredCardReceipts.clear();
      for (const entry of this.#cardUpdateQueue.values())
        entry.controller.abort();
      this.#cardUpdateQueue.clear();
    }
  }
  #cardKey(card: PendingCardState): string {
    return `${card.decisionId}:${card.version}:${card.kind}:${card.kind === "question" ? card.currentIndex : 0}`;
  }
  #schedulePendingRedraw(ctx: AdapterRunContext): void {
    const card = this.#pendingCard;
    const ref = this.#activeCardRef;
    const redraw = this.#pendingRedraw;
    if (!card || !ref || !redraw || !this.#cardTemplateId) return;
    const instanceId = text(redraw.messageId) || text(ref.messageId);
    const revision =
      typeof redraw.selectionRevision === "number"
        ? redraw.selectionRevision
        : (this.#cardContext?.revision ?? 0);
    if (
      instanceId !== text(ref.messageId) ||
      (typeof redraw.decisionId === "string" &&
        redraw.decisionId !== ref.decisionId) ||
      (typeof redraw.version === "number" && redraw.version !== ref.version)
    )
      return;
    const key = `${ref.decisionId}:${ref.version}:${instanceId}:${revision}`;
    if (this.#cardUpdateQueue.has(key)) return;
    const entry: CardUpdateEntry = { controller: new AbortController() };
    this.#cardUpdateQueue.set(key, entry);
    const selected = this.#cardContext?.selected ?? new Set<number>();
    void (async () => {
      try {
        await updateDingTalkCard({
          accessToken: this.#requireToken(),
          instanceId,
          card: buildDingTalkInteractiveCard(card, selected, revision),
          fetchImpl: this.#fetchImpl,
          signal: AbortSignal.any([ctx.signal, entry.controller.signal]),
          baseOriginOverride: this.#baseOriginOverride,
          beforeAttempt: ctx.verifyBindingActive,
          beforePhysicalSend: ctx.verifyBindingActive,
        });
        const liveRef = this.#activeCardRef;
        const liveRedraw = this.#pendingRedraw;
        const sameIdentity =
          this.#cardUpdateQueue.get(key) === entry &&
          liveRef !== undefined &&
          liveRef.tag === dingTalkCardDecisionTag(card.decisionId) &&
          liveRef.decisionId === card.decisionId &&
          liveRef.kind === card.kind &&
          liveRef.version === card.version &&
          text(liveRef.messageId) === instanceId &&
          (card.kind !== "question" ||
            liveRef.stepIndex === card.currentIndex) &&
          liveRedraw !== undefined &&
          liveRedraw.tag === dingTalkCardDecisionTag(card.decisionId) &&
          text(liveRedraw.messageId) === instanceId &&
          liveRedraw.decisionId === card.decisionId &&
          liveRedraw.kind === card.kind &&
          liveRedraw.version === card.version &&
          (card.kind !== "question" ||
            liveRedraw.stepIndex === card.currentIndex) &&
          liveRedraw.selectionRevision === revision;
        if (sameIdentity) {
          this.#pendingRedraw = undefined;
          await ctx.onStatus({
            runtimeStatus: "connected",
            adapterStatePatch: { pending_card_redraw: null },
          });
        }
      } catch (error) {
        if (
          !entry.controller.signal.aborted &&
          this.#cardUpdateQueue.get(key) === entry
        )
          this.#logger.log("warn", "channels.dingtalk_card_redraw_failed", {
            binding_id: this.#bindingId,
            error_code: error instanceof Error ? error.name : "unknown",
          });
      } finally {
        if (this.#cardUpdateQueue.get(key) === entry)
          this.#cardUpdateQueue.delete(key);
      }
    })();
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
      onAccessToken: (token) => {
        this.#accessToken = token;
      },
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
      const result = await sendDingTalkOutboundMedia({
        accessToken: this.#requireToken(),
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
      });
      return result;
    } catch (error) {
      return this.#mapError(error);
    }
  }
  #requireToken(): string {
    if (!this.#accessToken)
      throw new DingTalkPermanentError(
        "DINGTALK_NOT_CONNECTED",
        "DingTalk Stream is not connected yet.",
      );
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
      return {
        ok: false,
        retryable:
          !error.intentCasConflict &&
          (error.httpStatus === 429 ||
            error.httpStatus >= 500 ||
            error.httpStatus === 0),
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
      this.#enqueue({ message, ctx, attempt: 0 });
      return;
    }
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
          await this.#handleMessage(item.message, item.ctx, item.attempt);
        } catch (error) {
          this.#logger.log("warn", "channels.dingtalk_inbound_failed", {
            binding_id: this.#bindingId,
            error: String(error).slice(0, 200),
          });
        }
      }
    } finally {
      this.#draining = false;
    }
  }
  #keys(message: DingTalkMessage): string[] {
    return [text(message.messageId), text(message.msgId), text(message.eventId)]
      .filter(Boolean)
      .map((value) => `dingtalk:${value}`);
  }
  #duplicate(message: DingTalkMessage): boolean {
    const now = Date.now();
    for (const [key, at] of this.#completed)
      if (now - at > DINGTALK_MAX_DEDUP_TTL_MS) this.#completed.delete(key);
    const keys = this.#keys(message);
    if (keys.some((key) => this.#inFlight.has(key) || this.#completed.has(key)))
      return true;
    keys.forEach((key) => this.#inFlight.add(key));
    return false;
  }
  #complete(message: DingTalkMessage): void {
    const now = Date.now();
    const keys = this.#keys(message);
    keys.forEach((key) => {
      this.#inFlight.delete(key);
      this.#completed.set(key, now);
    });
    while (this.#completed.size > DINGTALK_MAX_DEDUP_ENTRIES)
      this.#completed.delete(this.#completed.keys().next().value as string);
  }
  async #handleMessage(
    message: DingTalkMessage,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<void> {
    if (message.conversationType !== "1") return;
    const sender = text(message.senderStaffId) || text(message.senderId);
    if (!sender || this.#duplicate(message)) return;
    const externalId =
      text(message.messageId) ||
      text(message.msgId) ||
      text(message.eventId) ||
      `${sender}:${Date.now()}`;
    try {
      const body = messageText(message);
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
        this.#complete(message);
        return;
      }
      if (sender !== this.#remoteUserId) {
        this.#complete(message);
        return;
      }
      const quote = Boolean(
        message.isReply ||
        message.quoteMessageId ||
        record(message.quote).msgId,
      );
      const media = this.#mediaDescriptor(message);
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
        for (const key of this.#keys(message)) this.#inFlight.delete(key);
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({ message, ctx, attempt: attempt + 1 });
        return;
      }
      this.#complete(message);
    } catch {
      for (const key of this.#keys(message)) this.#inFlight.delete(key);
      if (attempt < 3 && !ctx.signal.aborted) {
        await this.#sleepImpl(
          Math.min(10_000, 500 * 2 ** attempt),
          ctx.signal,
        ).catch(() => undefined);
        if (!ctx.signal.aborted)
          this.#enqueue({ message, ctx, attempt: attempt + 1 });
      } else this.#complete(message);
    }
  }
  #mediaDescriptor(message: DingTalkMessage):
    | {
        readonly url: string;
        readonly filename: string;
        readonly mediaType?: string;
      }
    | undefined {
    const source = record(message.picture).url
      ? record(message.picture)
      : record(message.file);
    const url =
      text(source.downloadUrl) || text(source.url) || text(source.mediaId);
    if (!url) return undefined;
    return {
      url,
      filename: text(source.fileName) || text(source.name) || "attachment",
      ...(text(source.mediaType) ? { mediaType: text(source.mediaType) } : {}),
    };
  }
  async #downloadMedia(
    media: {
      readonly url: string;
      readonly filename: string;
      readonly mediaType?: string;
    },
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<NonNullable<InboundChannelMessage["attachments"]>> {
    try {
      const bytes = await downloadDingTalkAttachment({
        accessToken: this.#requireToken(),
        url: media.url,
        fetchImpl: this.#fetchImpl,
        signal: ctx.signal,
        maxBytes: DINGTALK_MAX_INBOUND_MEDIA_BYTES,
      });
      return [
        {
          filename: media.filename,
          ...(media.mediaType ? { mediaType: media.mediaType } : {}),
          bytes,
        },
      ];
    } catch {
      if (attempt < 3 && !ctx.signal.aborted)
        throw new Error("DingTalk attachment retry");
      return [];
    }
  }

  async #handleCardCallback(
    message: DingTalkMessage,
    frame: DingTalkStreamFrame,
    ctx: AdapterRunContext,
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
    if (
      !parsed ||
      !ctx.onCardAction ||
      !this.#remoteUserId ||
      !this.#pendingCard
    )
      return;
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
    const cardKey = this.#cardKey(this.#pendingCard);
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
        ctx.shouldDeferCardCallback?.(
          buildChannelCallbackDeferralProbe(parsed, callbackId),
        );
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
        this.#cardContext = {
          ...this.#cardContext,
          selected,
          revision: this.#cardContext.revision + 1,
        };
        this.#pendingRedraw = {
          tag: ref.tag,
          messageId: this.#cardContext.instanceId,
          decisionId: pending.decisionId,
          kind: pending.kind,
          version: pending.version,
          stepIndex: parsed.stepIndex,
          selectionRevision: this.#cardContext.revision,
        };
        await ctx.onStatus({
          runtimeStatus: "connected",
          adapterStatePatch: { pending_card_redraw: this.#pendingRedraw },
        });
        this.#schedulePendingRedraw(ctx);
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
        ctx.shouldDeferCardCallback?.(
          buildChannelCallbackDeferralProbe(parsed, callbackId),
        );
        return;
      }
      const answerText =
        parsed.kind === "approval"
          ? parsed.approve
            ? "1"
            : "2"
          : parsed.kind === "checkbox_submit"
            ? "submit"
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
