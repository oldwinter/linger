import { sleep } from "@linger/service-kit";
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
import { parsePendingCardState } from "../../pending-card-codec.js";
import {
  buildChannelCallbackDeferralProbe,
  parseChannelPersistedCardRef,
  resolveChannelCallbackSubmissionPayload,
  type ChannelPersistedCardRef,
  type ParsedInteractiveCardAction,
} from "../../card-ref.js";
import {
  buildFeishuInteractiveCard,
  cardActionValueFromEvent,
  feishuCardDecisionTag,
  parseFeishuCardAction,
} from "./cards.js";
import {
  downloadFeishuResource,
  FeishuApiError,
  FeishuTransientError,
  mapFeishuSendError,
  sendFeishuMessage,
  TenantAccessTokenManager,
  updateFeishuInteractiveCard,
  uploadFeishuMedia,
} from "./rest.js";
import {
  FEISHU_CAPABILITIES,
  FEISHU_MAX_INBOUND_QUEUE,
  FEISHU_MAX_TEXT_CHARS,
  type FeishuRegion,
} from "./protocol.js";
import {
  extractFeishuPairingCode,
  splitFeishuPlainText,
  splitFeishuText,
} from "./markdown.js";
import {
  FeishuPermanentError,
  FeishuWsClient,
  type FeishuWebSocketFactory,
} from "./ws-client.js";

export interface FeishuAdapterOptions {
  readonly bindingId: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly region: FeishuRegion;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: FeishuWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly baseOriginOverride?: string;
}

interface QueuedEvent {
  readonly payload: Record<string, unknown>;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}

interface DeferredCardCallback {
  readonly key: string;
  readonly payload: Record<string, unknown>;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
}

interface CardIdentity {
  readonly messageId: string | undefined;
  readonly tag: string;
  readonly decisionId: string;
  readonly kind: "approval" | "question" | undefined;
  readonly version: number | undefined;
  readonly stepIndex: number | undefined;
  readonly selectionRevision: number | undefined;
}

interface QueuedCardPatch {
  readonly messageId: string;
  readonly card: Record<string, unknown>;
  readonly identity: CardIdentity;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
  readonly replacementGeneration: number;
  readonly abortController: AbortController;
  readonly allowSubmittedClear?: boolean;
}

const MAX_DEDUP_IDS = 2_000;
const MAX_QUOTE_CACHE = 200;
const MAX_DEFERRED_CARD_CALLBACKS = 64;
const MAX_DEFERRED_CARD_RETRIES = 5;
const MAX_CARD_PATCHES = 64;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function nested(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) current = record(current)?.[key];
  return current;
}

function cardCallbackMessageId(
  payload: Record<string, unknown>,
): string | undefined {
  return (
    stringValue(nested(payload, "event", "message", "message_id")) ??
    stringValue(nested(payload, "event", "context", "open_message_id")) ??
    stringValue(nested(payload, "event", "open_message_id")) ??
    stringValue(nested(payload, "message_id"))
  );
}

export function isFeishuCardActionForActiveRef(options: {
  readonly activeRef: ChannelPersistedCardRef<string> | undefined;
  readonly pendingCard: PendingCardState | undefined;
  readonly parsed: ParsedInteractiveCardAction;
  readonly callbackMessageId: string | undefined;
  readonly selectionRevision: number;
}): boolean {
  const { activeRef, pendingCard, parsed, callbackMessageId } = options;
  if (
    !activeRef ||
    !activeRef.messageId ||
    !callbackMessageId ||
    callbackMessageId !== activeRef.messageId ||
    !pendingCard ||
    activeRef.decisionId !== pendingCard.decisionId ||
    activeRef.tag !== parsed.tag ||
    parsed.tag !== feishuCardDecisionTag(pendingCard.decisionId) ||
    activeRef.version !== parsed.version ||
    activeRef.kind !== (parsed.kind === "approval" ? "approval" : "question")
  )
    return false;
  if (
    parsed.kind !== "approval" &&
    (pendingCard.kind !== "question" ||
      activeRef.stepIndex !== pendingCard.currentIndex ||
      parsed.stepIndex !== pendingCard.currentIndex)
  )
    return false;
  if (parsed.kind === "checkbox_toggle" || parsed.kind === "checkbox_submit") {
    if (
      parsed.selectionRevision === undefined ||
      activeRef.selectionRevision === undefined ||
      parsed.selectionRevision !== activeRef.selectionRevision ||
      parsed.selectionRevision !== options.selectionRevision
    )
      return false;
  }
  if (parsed.kind === "radio" || parsed.kind === "checkbox_toggle") {
    const question =
      pendingCard.kind === "question"
        ? pendingCard.questions[pendingCard.currentIndex]
        : undefined;
    if (
      !question ||
      parsed.optionIndex < 0 ||
      parsed.optionIndex >= question.options.length
    )
      return false;
  }
  return true;
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content !== "string") return "";
  try {
    const parsed = JSON.parse(content) as unknown;
    const object = record(parsed);
    if (object && typeof object.text === "string") return object.text;
    if (object && Array.isArray(object.content))
      return object.content
        .map((part) => stringValue(record(part)?.text) ?? "")
        .join("");
  } catch {
    // Feishu sends plain text content for a few legacy message types.
  }
  return content;
}

function postText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content !== "string") return "";
  try {
    const parsed = record(JSON.parse(content));
    if (!parsed) return content;
    const zh = record(parsed.zh_cn);
    const parts: readonly unknown[] = Array.isArray(parsed.content)
      ? parsed.content
      : Array.isArray(zh?.content)
        ? zh.content
        : [];
    return parts
      .map((part) => {
        const item = record(part);
        if (!item) return "";
        if (typeof item.text === "string") return item.text;
        if (typeof item.tag === "string" && item.tag === "a")
          return stringValue(item.text) ?? stringValue(item.href) ?? "";
        return "";
      })
      .join("");
  } catch {
    return content;
  }
}

function senderOpenId(payload: Record<string, unknown>): string | undefined {
  return (
    stringValue(nested(payload, "event", "sender", "sender_id", "open_id")) ??
    stringValue(nested(payload, "sender", "sender_id", "open_id"))
  );
}

function isP2PUserMessage(payload: Record<string, unknown>): boolean {
  const message = record(nested(payload, "event", "message"));
  return (
    record(nested(payload, "event", "sender")) !== undefined &&
    nested(payload, "event", "message", "chat_type") === "p2p" &&
    nested(payload, "event", "sender", "sender_type") === "user" &&
    Boolean(senderOpenId(payload)) &&
    Boolean(message)
  );
}

function mediaContent(
  message: Record<string, unknown>,
): Record<string, unknown> | undefined {
  try {
    return typeof message.content === "string"
      ? record(JSON.parse(message.content))
      : record(message.content);
  } catch {
    return undefined;
  }
}

function mediaDescriptor(message: Record<string, unknown>):
  | {
      readonly key: string;
      readonly type: "image" | "file";
      readonly filename: string;
    }
  | undefined {
  const type =
    stringValue(message.message_type) ?? stringValue(message.msg_type);
  if (type === "image") {
    const key = stringValue(mediaContent(message)?.image_key);
    return key ? { key, type: "image", filename: "image" } : undefined;
  }
  if (type === "file") {
    try {
      const content = mediaContent(message);
      const key = stringValue(content?.file_key);
      return key
        ? {
            key,
            type: "file",
            filename: stringValue(content?.file_name) ?? "attachment",
          }
        : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Feishu/Lark official long-connection adapter. It keeps all network work outbound. */
export class FeishuAdapter implements ChannelAdapter {
  readonly provider = "feishu" as const;
  readonly capabilities = FEISHU_CAPABILITIES;
  readonly #bindingId: string;
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #region: FeishuRegion;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #baseOriginOverride: string | undefined;
  readonly #tokens: TenantAccessTokenManager;
  readonly #wsFactory: FeishuWebSocketFactory | undefined;
  readonly #seenEventIds = new Map<string, number>();
  readonly #seenMessageIds = new Map<string, number>();
  readonly #quoteCache = new Map<string, string>();
  readonly #queue: QueuedEvent[] = [];
  readonly #deferredCardQueue: DeferredCardCallback[] = [];
  readonly #deferredCardKeys = new Set<string>();
  readonly #seenCardActionIds = new Map<string, number>();
  readonly #cardPatchQueue: string[] = [];
  readonly #cardPatchKeys = new Set<string>();
  readonly #cardPatches = new Map<string, QueuedCardPatch>();
  #draining = false;
  #drainingDeferredCards = false;
  #drainingCardPatches = false;
  #remoteUserId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #cooldownUntilMs: number;
  #pendingCard: PendingCardState | undefined;
  #cardMessageId: string | undefined;
  #activeCardRef: ChannelPersistedCardRef<string> | undefined;
  #cardReplacementGen = 0;
  #pendingSubmitClear:
    | { readonly identity: CardIdentity; readonly generation: number }
    | undefined;
  #ownSubmittedCardClear:
    | { readonly identity: CardIdentity; readonly generation: number }
    | undefined;
  #client: FeishuWsClient | undefined;
  #selection = new Set<number>();
  #selectionRevision = 0;

  constructor(options: FeishuAdapterOptions) {
    this.#bindingId = options.bindingId;
    this.#appId = options.appId.trim();
    this.#appSecret = options.appSecret.trim();
    this.#region = options.region;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#baseOriginOverride = options.baseOriginOverride;
    this.#wsFactory = options.webSocketFactory;
    this.#tokens = new TenantAccessTokenManager({
      region: options.region,
      appId: this.#appId,
      appSecret: this.#appSecret,
      fetchImpl: this.#fetchImpl,
      ...(this.#baseOriginOverride
        ? { baseOriginOverride: this.#baseOriginOverride }
        : {}),
    });
    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;
    this.#pendingCard =
      options.initialPendingCard ??
      parsePendingCardState(record(options.initialState?.pending_card));
    this.syncAdapterCardState(options.initialState);
  }

  splitText(text: string): readonly string[] {
    return splitFeishuText(text, FEISHU_MAX_TEXT_CHARS);
  }
  splitPlainText(text: string): readonly string[] {
    return splitFeishuPlainText(text, FEISHU_MAX_TEXT_CHARS);
  }

  canSend(): SendPreflight {
    if (isNodeAirgapBlockingOutbound())
      return { ok: false, errorCode: "AIRGAP_BLOCKED", runtimeStatus: "error" };
    if (this.#cooldownUntilMs > Date.now())
      return {
        ok: false,
        errorCode: "FEISHU_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil((this.#cooldownUntilMs - Date.now()) / 1000),
      };
    if (!this.#remoteUserId)
      return { ok: false, errorCode: "FEISHU_NOT_PAIRED" };
    return { ok: true };
  }

  syncPendingCard(card: PendingCardState | undefined): void {
    const ownSubmitClear =
      !card &&
      this.#pendingSubmitClear &&
      this.#pendingCard &&
      this.#cardIdentityMatches(this.#pendingSubmitClear.identity) &&
      this.#cardReplacementGen === this.#pendingSubmitClear.generation;
    if (ownSubmitClear) {
      this.#ownSubmittedCardClear = {
        identity: this.#pendingSubmitClear!.identity,
        generation: this.#pendingSubmitClear!.generation,
      };
      this.#clearCardPatches();
      this.#pendingCard = undefined;
      this.#cardMessageId = undefined;
      this.#activeCardRef = undefined;
      this.#selection.clear();
      this.#selectionRevision = 0;
      return;
    }
    const targetChanged =
      card?.decisionId !== this.#pendingCard?.decisionId ||
      card?.kind !== this.#pendingCard?.kind ||
      card?.version !== this.#pendingCard?.version ||
      (card?.kind === "question" &&
        this.#pendingCard?.kind === "question" &&
        card.currentIndex !== this.#pendingCard.currentIndex);
    if (targetChanged) {
      this.#cardReplacementGen += 1;
      this.#clearCardPatches();
      this.#ownSubmittedCardClear = undefined;
      this.#selection.clear();
      this.#selectionRevision = 0;
      this.#cardMessageId = undefined;
      this.#activeCardRef = undefined;
    }
    this.#pendingCard = card;
    if (!card) {
      this.#cardMessageId = undefined;
      this.#activeCardRef = undefined;
      this.#selection.clear();
      this.#selectionRevision = 0;
    }
  }
  syncAdapterCardState(state: Record<string, unknown> | undefined): void {
    const ref = parseChannelPersistedCardRef(state?.active_card_ref, (value) =>
      typeof value === "string" ? value : undefined,
    );
    if (!ref) {
      if (this.#activeCardRef) {
        this.#cardReplacementGen += 1;
        this.#clearCardPatches();
        this.#ownSubmittedCardClear = undefined;
      }
      this.#activeCardRef = undefined;
      this.#cardMessageId = undefined;
      return;
    }
    if (
      this.#activeCardRef &&
      !this.#sameCardIdentity(this.#activeCardRef, ref)
    ) {
      this.#cardReplacementGen += 1;
      this.#clearCardPatches();
      this.#ownSubmittedCardClear = undefined;
    }
    this.#activeCardRef = ref;
    this.#cardMessageId = ref.messageId;
    this.#selection = new Set(ref.selectedCheckboxes ?? []);
    this.#selectionRevision = ref.selectionRevision ?? 0;
  }
  getPendingCardStatePatch(
    card: PendingCardState,
  ): Record<string, unknown> | undefined {
    if (!this.#cardMessageId) return undefined;
    const activeCardRef: ChannelPersistedCardRef<string> = {
      tag: feishuCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      messageId: this.#cardMessageId,
      ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
      selectedCheckboxes: [...this.#selection].sort((a, b) => a - b),
      selectionRevision: this.#selectionRevision,
    };
    this.#activeCardRef = activeCardRef;
    return {
      active_card_ref: {
        ...activeCardRef,
      },
    };
  }
  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    const id = externalId.trim();
    const messageId = teamHubMessageId.trim();
    if (!id || !messageId) return undefined;
    this.#quoteCache.set(id, messageId);
    while (this.#quoteCache.size > MAX_QUOTE_CACHE)
      this.#quoteCache.delete(this.#quoteCache.keys().next().value as string);
    return {
      quote_cache: [...this.#quoteCache].map(([key, value]) => ({
        id: key,
        messageId: value,
      })),
    };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    const airgapController = new AbortController();
    const runSignal = AbortSignal.any([ctx.signal, airgapController.signal]);
    const runCtx = { ...ctx, signal: runSignal };
    const offAirgap = onNodeAirgapChange((enabled) => {
      if (enabled && !airgapController.signal.aborted) {
        this.#tokens.clear();
        this.#client?.close();
        this.#clearDeferredCardCallbacks();
        this.#clearCardPatches();
        airgapController.abort();
      }
    });
    this.#runSignal = runSignal;
    this.#client = new FeishuWsClient({
      bindingId: this.#bindingId,
      region: this.#region,
      appId: this.#appId,
      appSecret: this.#appSecret,
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      ...(this.#wsFactory ? { webSocketFactory: this.#wsFactory } : {}),
      ...(this.#baseOriginOverride
        ? { baseOriginOverride: this.#baseOriginOverride }
        : {}),
      onConnected: () => {
        void runCtx.onStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
        });
      },
      onDisconnected: () => undefined,
      onFatalError: (error) => this.#reportFatal(runCtx, error),
      onData: (frame, payload) => {
        void frame;
        this.#enqueue({ payload, ctx: runCtx, attempt: 0 });
      },
    });
    // The client owns the credentials only through this adapter instance. The
    // token manager remains cleared when the run exits or Air-Gapped Mode cuts it.
    try {
      await this.#client.start(runSignal);
    } finally {
      offAirgap();
      this.#client.close();
      this.#tokens.clear();
      this.#clearDeferredCardCallbacks();
      this.#clearCardPatches();
      this.#seenCardActionIds.clear();
      this.#runSignal = undefined;
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const blocked = this.#preflight(message.signal);
    if (blocked) return blocked;
    const signal = this.#signal(message.signal);
    let lastId: string | undefined;
    let lastAt: number | undefined;
    try {
      for (const chunk of splitFeishuPlainText(message.text)) {
        const outcome = await sendFeishuMessage({
          region: this.#region,
          tokenManager: this.#tokens,
          receiveId: this.#remoteUserId!,
          content: JSON.stringify({ text: chunk }),
          signal,
          fetchImpl: this.#fetchImpl,
          beforePhysicalSend: () => this.#beforePhysicalSend(message),
          disarmPhysicalSend: message.disarmPhysicalSend,
        });
        lastId = outcome.messageId ?? lastId;
        lastAt = outcome.createTimeMs ?? lastAt;
      }
      return {
        ok: true,
        ...(lastId ? { sentMessageId: lastId } : {}),
        ...(lastAt ? { sentAtMs: lastAt } : {}),
      };
    } catch (error) {
      return this.#mapSendError(error, message.signal);
    }
  }

  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    const blocked = this.#preflight(card.signal);
    if (blocked) return blocked;
    const signal = this.#signal(card.signal);
    this.#selection.clear();
    this.#selectionRevision = 0;
    try {
      const result = await sendFeishuMessage({
        region: this.#region,
        tokenManager: this.#tokens,
        receiveId: this.#remoteUserId!,
        content: JSON.stringify(buildFeishuInteractiveCard(card.state)),
        messageType: "interactive",
        signal,
        fetchImpl: this.#fetchImpl,
        beforePhysicalSend: () => this.#beforePhysicalSend(card),
        disarmPhysicalSend: card.disarmPhysicalSend,
      });
      if (
        result.messageId &&
        this.#activeCardRef &&
        (this.#activeCardRef.messageId !== result.messageId ||
          !this.#pendingCardMatches(card.state))
      ) {
        this.#cardReplacementGen += 1;
        this.#clearCardPatches();
        this.#ownSubmittedCardClear = undefined;
      }
      this.#cardMessageId = result.messageId;
      this.#pendingCard = card.state;
      return {
        ok: true,
        ...(result.messageId
          ? {
              sentMessageId: result.messageId,
              adapterStatePatch: this.getPendingCardStatePatch(card.state),
            }
          : {}),
        ...(result.createTimeMs ? { sentAtMs: result.createTimeMs } : {}),
      };
    } catch (error) {
      return this.#mapSendError(error, card.signal);
    }
  }

  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const blocked = this.#preflight(media.signal);
    if (blocked) return blocked;
    const signal = this.#signal(media.signal);
    try {
      const upload = await uploadFeishuMedia({
        region: this.#region,
        tokenManager: this.#tokens,
        bytes: media.bytes,
        filename: media.filename,
        mediaType: media.mediaType,
        kind: media.mediaType?.startsWith("image/") ? "image" : "file",
        signal,
        fetchImpl: this.#fetchImpl,
        beforePhysicalSend: () => this.#beforePhysicalSend(media),
        disarmPhysicalSend: media.disarmPhysicalSend,
      });
      const content =
        upload.kind === "image"
          ? JSON.stringify({ image_key: upload.key })
          : JSON.stringify({ file_key: upload.key, file_name: media.filename });
      const sent = await sendFeishuMessage({
        region: this.#region,
        tokenManager: this.#tokens,
        receiveId: this.#remoteUserId!,
        content,
        messageType: upload.kind,
        signal,
        fetchImpl: this.#fetchImpl,
        beforePhysicalSend: () => this.#beforePhysicalSend(media),
        disarmPhysicalSend: media.disarmPhysicalSend,
      });
      return {
        ok: true,
        ...(sent.messageId ? { sentMessageId: sent.messageId } : {}),
      };
    } catch (error) {
      return this.#mapSendError(error, media.signal);
    }
  }

  async #reportFatal(
    ctx: AdapterRunContext,
    error: FeishuPermanentError,
  ): Promise<void> {
    await ctx.onStatus({
      runtimeStatus: "auth_expired",
      errorCode: error.errorCode,
    });
    this.#logger.log("warn", "channels.feishu_permanent_error", {
      binding_id: this.#bindingId,
      error_code: error.errorCode,
    });
  }

  #enqueue(event: QueuedEvent): void {
    if (this.#queue.length >= FEISHU_MAX_INBOUND_QUEUE) {
      this.#queue.shift();
      this.#logger.log("warn", "channels.feishu_inbound_queue_full", {
        binding_id: this.#bindingId,
      });
    }
    this.#queue.push(event);
    void this.#drainQueue();
  }

  async #drainQueue(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (
        this.#queue.length > 0 &&
        !this.#runSignal?.aborted &&
        !isNodeAirgapBlockingOutbound()
      ) {
        const item = this.#queue.shift();
        if (item) await this.#handleEvent(item.payload, item.ctx, item.attempt);
      }
    } finally {
      this.#draining = false;
    }
  }

  async #handleEvent(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<void> {
    const eventType =
      stringValue(nested(payload, "header", "event_type")) ??
      stringValue(payload.type);
    if (eventType === "card.action.trigger")
      return this.#handleCard(payload, ctx, attempt);
    if (eventType !== "im.message.receive_v1" || !isP2PUserMessage(payload))
      return;
    const message = record(nested(payload, "event", "message"));
    const sender = senderOpenId(payload);
    if (!message || !sender) return;
    const eventId = stringValue(nested(payload, "header", "event_id"));
    const messageId = stringValue(message.message_id);
    const dedupId = messageId ?? eventId;
    if (!dedupId || (attempt === 0 && this.#isDuplicate(eventId, messageId)))
      return;
    if (attempt === 0) this.#rememberSeen(eventId, messageId);
    const quoteId =
      stringValue(message.parent_id) ?? stringValue(message.root_id);
    const type =
      stringValue(message.message_type) ??
      stringValue(message.msg_type) ??
      "text";
    const media = mediaDescriptor(message);
    const hasMedia = Boolean(media) || type === "image" || type === "file";
    const rawText = type === "post" ? postText(message) : messageText(message);
    if (!this.#remoteUserId) {
      const code = extractFeishuPairingCode(rawText);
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
    let attachments: InboundChannelMessage["attachments"];
    let mediaFailed = false;
    if (media) {
      try {
        const bytes = await downloadFeishuResource({
          region: this.#region,
          tokenManager: this.#tokens,
          messageId: messageId ?? dedupId,
          fileKey: media.key,
          type: media.type,
          fetchImpl: this.#fetchImpl,
          signal: ctx.signal,
        });
        attachments = [{ filename: media.filename, bytes }];
      } catch (error) {
        mediaFailed = true;
        if (
          error instanceof FeishuTransientError ||
          (error instanceof FeishuApiError &&
            (error.httpStatus === 429 || error.httpStatus >= 500))
        ) {
          if (attempt < 3) {
            const retryDelay = Math.min(10_000, 500 * 2 ** attempt);
            void this.#sleepImpl(retryDelay, ctx.signal)
              .then(() => {
                if (!ctx.signal.aborted && !isNodeAirgapBlockingOutbound())
                  this.#enqueue({ payload, ctx, attempt: attempt + 1 });
              })
              .catch(() => undefined);
            return;
          }
          this.#logger.log("warn", "channels.feishu_media_retryable_error", {
            binding_id: this.#bindingId,
            external_id: dedupId,
          });
        }
      }
    }
    await ctx.onInbound({
      externalId: messageId ?? dedupId,
      senderExternalId: sender,
      text: rawText,
      ...(attachments ? { attachments } : {}),
      ...(hasMedia ? { hasMedia: true, allowTextDecisionReply: false } : {}),
      ...(quoteId
        ? { hasQuoteReference: true, replyToExternalId: quoteId }
        : {}),
      receivedAtMs: Date.now(),
      adapterStatePatch: mediaFailed
        ? { last_media_error: "download_failed" }
        : undefined,
    });
  }

  async #handleCard(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
  ): Promise<void> {
    const cardMessage = record(nested(payload, "event", "message"));
    if (cardMessage && cardMessage.chat_type !== "p2p") return;
    if (!cardMessage && nested(payload, "event", "chat_type") !== "p2p") return;
    const operator =
      stringValue(nested(payload, "event", "operator", "open_id")) ??
      stringValue(nested(payload, "operator", "open_id"));
    if (!operator || !this.#remoteUserId || operator !== this.#remoteUserId)
      return;
    const value = cardActionValueFromEvent(
      record(nested(payload, "event")) ?? payload,
    );
    const parsed = parseFeishuCardAction(value);
    if (!parsed) return;
    if (attempt === 0 && this.#isDuplicateCardAction(payload)) return;
    const pendingCard = this.#pendingCard;
    const decisionId = pendingCard?.decisionId;
    const activeRef = this.#activeCardRef;
    const callbackMessageId = cardCallbackMessageId(payload);
    const deferIfNeeded = (): void => {
      const probe = buildChannelCallbackDeferralProbe(
        parsed,
        callbackMessageId,
      );
      if (ctx.shouldDeferCardCallback?.(probe)) {
        this.#enqueueDeferredCardCallback(payload, ctx, attempt + 1);
      }
    };
    if (!decisionId || !activeRef) {
      deferIfNeeded();
      return;
    }
    if (
      !isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard,
        parsed,
        callbackMessageId,
        selectionRevision: this.#selectionRevision,
      })
    ) {
      // A persisted card can advance while the adapter still holds its prior
      // snapshot. Give the supervisor a chance to hydrate before rejecting.
      deferIfNeeded();
      return;
    }
    if (parsed.kind === "checkbox_toggle") {
      const beforeIdentity = this.#cardIdentity(activeRef);
      const beforeGeneration = this.#cardReplacementGen;
      const nextSelection = new Set(this.#selection);
      if (nextSelection.has(parsed.optionIndex))
        nextSelection.delete(parsed.optionIndex);
      else nextSelection.add(parsed.optionIndex);
      const nextRevision = this.#selectionRevision + 1;
      const nextActiveCardRef: ChannelPersistedCardRef<string> = {
        ...activeRef,
        selectedCheckboxes: [...nextSelection].sort((a, b) => a - b),
        selectionRevision: nextRevision,
      };
      const card = buildFeishuInteractiveCard(
        pendingCard,
        nextSelection,
        nextRevision,
      );
      const persisted = await ctx
        .onStatus({
          runtimeStatus: "connected",
          adapterStatePatch: { active_card_ref: nextActiveCardRef },
        })
        .then((result) => result === true)
        .catch(() => false);
      if (!persisted) {
        this.#enqueueDeferredCardCallback(payload, ctx, attempt + 1);
        return;
      }
      if (
        ctx.signal.aborted ||
        isNodeAirgapBlockingOutbound() ||
        this.#cardReplacementGen !== beforeGeneration ||
        !this.#cardIdentityMatches(beforeIdentity) ||
        !this.#pendingCardMatches(pendingCard)
      ) {
        return;
      }
      this.#selection = nextSelection;
      this.#selectionRevision = nextRevision;
      this.#activeCardRef = nextActiveCardRef;
      if (this.#cardMessageId) {
        this.#enqueueCardPatch({
          messageId: this.#cardMessageId,
          card: card as unknown as Record<string, unknown>,
          identity: this.#cardIdentity(nextActiveCardRef),
          ctx,
          attempt,
          replacementGeneration: beforeGeneration,
          abortController: new AbortController(),
        });
      }
      return;
    }
    if (!ctx.onCardAction) return;
    const resolved = resolveChannelCallbackSubmissionPayload(
      parsed,
      decisionId,
      this.#selection,
      undefined,
    );
    if (!resolved.ok) return;
    const answerText = resolved.answerText;
    const sender = operator;
    const preSubmitIdentity = {
      messageId: activeRef.messageId,
      tag: activeRef.tag,
      decisionId: activeRef.decisionId,
      kind: activeRef.kind,
      version: activeRef.version,
      stepIndex: activeRef.stepIndex,
      selectionRevision: activeRef.selectionRevision,
    } as const;
    const submittedMessageId = this.#cardMessageId;
    const submittedCard = pendingCard;
    const submittedSelection = new Set(this.#selection);
    const submittedSelectionRevision = this.#selectionRevision;
    const submittedGeneration = this.#cardReplacementGen;
    this.#pendingSubmitClear = {
      identity: preSubmitIdentity,
      generation: submittedGeneration,
    };
    let outcome: Awaited<
      ReturnType<NonNullable<AdapterRunContext["onCardAction"]>>
    >;
    try {
      outcome = await ctx.onCardAction({
        externalId:
          stringValue(nested(payload, "header", "event_id")) ??
          `${decisionId}:${parsed.version}`,
        senderExternalId: sender,
        decisionId,
        expectedVersion: parsed.version,
        ...(parsed.kind === "radio" || parsed.kind === "checkbox_submit"
          ? { stepIndex: parsed.stepIndex }
          : {}),
        answerText,
        signal: ctx.signal,
      });
    } finally {
      this.#pendingSubmitClear = undefined;
    }
    if (outcome === "deferred" || outcome === "error") {
      this.#enqueueDeferredCardCallback(payload, ctx, attempt + 1);
      return;
    }
    const currentRefMatches =
      this.#cardReplacementGen === submittedGeneration &&
      this.#cardIdentityMatches(preSubmitIdentity) &&
      this.#pendingCardMatches(submittedCard);
    const submittedClearMatches =
      !ctx.signal.aborted &&
      this.#cardReplacementGen === submittedGeneration &&
      this.#pendingCard === undefined &&
      this.#activeCardRef === undefined &&
      this.#cardMessageId === undefined &&
      this.#ownSubmittedCardClear &&
      this.#sameCardIdentity(
        this.#ownSubmittedCardClear.identity,
        preSubmitIdentity,
      ) &&
      this.#ownSubmittedCardClear.generation === submittedGeneration;
    if (
      outcome === "submitted" &&
      submittedMessageId &&
      (currentRefMatches || submittedClearMatches)
    ) {
      const card = buildFeishuInteractiveCard(
        submittedCard,
        submittedSelection,
        submittedSelectionRevision,
      );
      const disabledElements = card.elements.map((element) => {
        if (element.tag !== "action" || !Array.isArray(element.actions))
          return element;
        return {
          ...element,
          actions: element.actions.map((action) => ({
            ...action,
            disabled: true,
          })),
        };
      });
      this.#enqueueCardPatch({
        messageId: submittedMessageId,
        card: { ...card, elements: disabledElements },
        identity: preSubmitIdentity,
        ctx,
        attempt,
        replacementGeneration: submittedGeneration,
        abortController: new AbortController(),
        ...(submittedClearMatches ? { allowSubmittedClear: true } : {}),
      });
    }
  }

  #deferredCardKey(payload: Record<string, unknown>): string {
    const eventId = stringValue(nested(payload, "header", "event_id")) ?? "";
    const messageId = cardCallbackMessageId(payload) ?? "";
    const value = cardActionValueFromEvent(
      record(nested(payload, "event")) ?? payload,
    );
    return `${eventId}|${messageId}|${value}`;
  }

  #isDuplicateCardAction(payload: Record<string, unknown>): boolean {
    const now = Date.now();
    this.#pruneSeen(this.#seenCardActionIds, now);
    const eventId = stringValue(nested(payload, "header", "event_id"));
    const messageId = cardCallbackMessageId(payload) ?? "";
    const value = cardActionValueFromEvent(
      record(nested(payload, "event")) ?? payload,
    );
    const key = eventId
      ? `event:${eventId}`
      : `action:${messageId}:${value ?? ""}`;
    if (this.#seenCardActionIds.has(key)) return true;
    this.#seenCardActionIds.set(key, now);
    while (this.#seenCardActionIds.size > MAX_DEDUP_IDS)
      this.#seenCardActionIds.delete(
        this.#seenCardActionIds.keys().next().value as string,
      );
    return false;
  }

  #cardIdentity(
    ref: Pick<
      ChannelPersistedCardRef<string>,
      | "messageId"
      | "tag"
      | "decisionId"
      | "kind"
      | "version"
      | "stepIndex"
      | "selectionRevision"
    >,
  ): CardIdentity {
    return {
      messageId: ref.messageId,
      tag: ref.tag,
      decisionId: ref.decisionId,
      kind: ref.kind,
      version: ref.version,
      stepIndex: ref.stepIndex,
      selectionRevision: ref.selectionRevision,
    };
  }

  #cardIdentityMatches(identity: CardIdentity): boolean {
    const current = this.#activeCardRef;
    if (!current) return false;
    const currentIdentity = this.#cardIdentity(current);
    return (
      this.#cardMessageId === identity.messageId &&
      currentIdentity.messageId === identity.messageId &&
      currentIdentity.tag === identity.tag &&
      currentIdentity.decisionId === identity.decisionId &&
      currentIdentity.kind === identity.kind &&
      currentIdentity.version === identity.version &&
      currentIdentity.stepIndex === identity.stepIndex &&
      currentIdentity.selectionRevision === identity.selectionRevision
    );
  }

  #sameCardIdentity(
    left: Pick<
      ChannelPersistedCardRef<string>,
      | "messageId"
      | "tag"
      | "decisionId"
      | "kind"
      | "version"
      | "stepIndex"
      | "selectionRevision"
    >,
    right: Pick<
      ChannelPersistedCardRef<string>,
      | "messageId"
      | "tag"
      | "decisionId"
      | "kind"
      | "version"
      | "stepIndex"
      | "selectionRevision"
    >,
  ): boolean {
    return (
      left.messageId === right.messageId &&
      left.tag === right.tag &&
      left.decisionId === right.decisionId &&
      left.kind === right.kind &&
      left.version === right.version &&
      left.stepIndex === right.stepIndex &&
      left.selectionRevision === right.selectionRevision
    );
  }

  #pendingCardMatches(card: PendingCardState): boolean {
    const current = this.#pendingCard;
    return Boolean(
      current &&
      current.decisionId === card.decisionId &&
      current.kind === card.kind &&
      current.version === card.version &&
      (current.kind !== "question" ||
        card.kind !== "question" ||
        current.currentIndex === card.currentIndex),
    );
  }

  #cardPatchIdentityMatches(item: QueuedCardPatch): boolean {
    if (this.#cardReplacementGen !== item.replacementGeneration) return false;
    if (!item.allowSubmittedClear)
      return this.#cardIdentityMatches(item.identity);
    return Boolean(
      item.allowSubmittedClear &&
      this.#pendingCard === undefined &&
      this.#activeCardRef === undefined &&
      this.#cardMessageId === undefined &&
      this.#cardReplacementGen === item.replacementGeneration &&
      this.#ownSubmittedCardClear &&
      this.#sameCardIdentity(
        this.#ownSubmittedCardClear.identity,
        item.identity,
      ) &&
      this.#ownSubmittedCardClear.generation === item.replacementGeneration,
    );
  }

  #enqueueCardPatch(item: QueuedCardPatch): void {
    if (
      item.attempt > MAX_DEFERRED_CARD_RETRIES ||
      item.ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    const existing = this.#cardPatches.get(item.messageId);
    if (!existing && this.#cardPatches.size >= MAX_CARD_PATCHES) {
      this.#logger.log("warn", "channels.feishu_card_patch_queue_full", {
        binding_id: this.#bindingId,
      });
      return;
    }
    existing?.abortController.abort();
    this.#cardPatches.set(item.messageId, item);
    if (!this.#cardPatchKeys.has(item.messageId)) {
      this.#cardPatchKeys.add(item.messageId);
      this.#cardPatchQueue.push(item.messageId);
    }
    void this.#drainCardPatches();
  }

  async #drainCardPatches(): Promise<void> {
    if (this.#drainingCardPatches) return;
    this.#drainingCardPatches = true;
    try {
      while (
        this.#cardPatchQueue.length > 0 &&
        !isNodeAirgapBlockingOutbound()
      ) {
        const messageId = this.#cardPatchQueue.shift();
        if (!messageId) continue;
        this.#cardPatchKeys.delete(messageId);
        const item = this.#cardPatches.get(messageId);
        if (!item) continue;
        const delayMs = Math.min(5_000, 100 * 2 ** item.attempt);
        const sleepSignal = AbortSignal.any([
          item.ctx.signal,
          item.abortController.signal,
        ]);
        await this.#sleepImpl(delayMs, sleepSignal).catch(() => undefined);
        if (this.#cardPatches.get(messageId) !== item) continue;
        if (
          item.ctx.signal.aborted ||
          item.abortController.signal.aborted ||
          isNodeAirgapBlockingOutbound() ||
          !this.#cardPatchIdentityMatches(item)
        ) {
          this.#cardPatches.delete(messageId);
          continue;
        }
        try {
          await updateFeishuInteractiveCard({
            region: this.#region,
            tokenManager: this.#tokens,
            messageId: item.messageId,
            card: item.card,
            signal: AbortSignal.any([
              item.ctx.signal,
              item.abortController.signal,
            ]),
            fetchImpl: this.#fetchImpl,
          });
          if (this.#cardPatches.get(messageId) === item)
            this.#cardPatches.delete(messageId);
        } catch {
          if (this.#cardPatches.get(messageId) === item) {
            this.#cardPatches.delete(messageId);
            this.#enqueueCardPatch({
              ...item,
              attempt: item.attempt + 1,
              abortController: new AbortController(),
            });
          }
        }
      }
    } finally {
      this.#drainingCardPatches = false;
    }
  }

  #clearCardPatches(): void {
    for (const item of this.#cardPatches.values()) item.abortController.abort();
    this.#cardPatchQueue.length = 0;
    this.#cardPatchKeys.clear();
    this.#cardPatches.clear();
  }

  #enqueueDeferredCardCallback(
    payload: Record<string, unknown>,
    ctx: AdapterRunContext,
    attempt: number,
  ): void {
    if (
      attempt > MAX_DEFERRED_CARD_RETRIES ||
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    const key = this.#deferredCardKey(payload);
    if (this.#deferredCardKeys.has(key)) return;
    if (this.#deferredCardQueue.length >= MAX_DEFERRED_CARD_CALLBACKS) {
      this.#logger.log("warn", "channels.feishu_card_callback_queue_full", {
        binding_id: this.#bindingId,
      });
      return;
    }
    this.#deferredCardKeys.add(key);
    this.#deferredCardQueue.push({ key, payload, ctx, attempt });
    void this.#drainDeferredCardCallbacks();
  }

  async #drainDeferredCardCallbacks(): Promise<void> {
    if (this.#drainingDeferredCards) return;
    this.#drainingDeferredCards = true;
    try {
      while (
        this.#deferredCardQueue.length > 0 &&
        !isNodeAirgapBlockingOutbound()
      ) {
        const item = this.#deferredCardQueue.shift();
        if (!item) continue;
        const delayMs = Math.min(5_000, 100 * 2 ** item.attempt);
        await this.#sleepImpl(delayMs, item.ctx.signal).catch(() => undefined);
        if (item.ctx.signal.aborted || isNodeAirgapBlockingOutbound()) {
          this.#clearDeferredCardCallbacks();
          break;
        }
        this.#deferredCardKeys.delete(item.key);
        await this.#handleCard(item.payload, item.ctx, item.attempt);
      }
      if (isNodeAirgapBlockingOutbound()) this.#clearDeferredCardCallbacks();
    } finally {
      this.#drainingDeferredCards = false;
    }
  }

  #clearDeferredCardCallbacks(): void {
    this.#deferredCardQueue.length = 0;
    this.#deferredCardKeys.clear();
  }

  #isDuplicate(
    eventId: string | undefined,
    messageId: string | undefined,
  ): boolean {
    const now = Date.now();
    this.#pruneSeen(this.#seenEventIds, now);
    this.#pruneSeen(this.#seenMessageIds, now);
    return Boolean(
      (eventId && this.#seenEventIds.has(eventId)) ||
      (messageId && this.#seenMessageIds.has(messageId)),
    );
  }
  #rememberSeen(
    eventId: string | undefined,
    messageId: string | undefined,
  ): void {
    const now = Date.now();
    if (eventId) this.#seenEventIds.set(eventId, now);
    if (messageId) this.#seenMessageIds.set(messageId, now);
    while (this.#seenEventIds.size > MAX_DEDUP_IDS)
      this.#seenEventIds.delete(
        this.#seenEventIds.keys().next().value as string,
      );
    while (this.#seenMessageIds.size > MAX_DEDUP_IDS)
      this.#seenMessageIds.delete(
        this.#seenMessageIds.keys().next().value as string,
      );
  }
  #pruneSeen(map: Map<string, number>, now: number): void {
    for (const [id, createdAt] of map) {
      if (now - createdAt > 10 * 60_000) map.delete(id);
    }
  }
  #signal(signal?: AbortSignal): AbortSignal | undefined {
    return signal && this.#runSignal
      ? AbortSignal.any([signal, this.#runSignal])
      : (signal ?? this.#runSignal);
  }
  #preflight(signal?: AbortSignal): SendOutcome | undefined {
    if (signal?.aborted)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "CHANNEL_ABORTED",
      };
    const preflight = this.canSend();
    return preflight.ok
      ? undefined
      : { ...preflight, retryable: false, confirmedNotSent: true };
  }
  async #beforePhysicalSend(
    message:
      | OutboundChannelMessage
      | OutboundChannelCard
      | OutboundChannelMedia,
  ): Promise<boolean> {
    if (
      message.beforeAttempt &&
      !(await message.beforeAttempt(this.#runSignal))
    )
      return false;
    if (isNodeAirgapBlockingOutbound() || this.#cooldownUntilMs > Date.now())
      return false;
    return message.beforePhysicalSend
      ? message.beforePhysicalSend(this.#runSignal)
      : true;
  }
  #mapSendError(error: unknown, signal?: AbortSignal): SendOutcome {
    const outcome = mapFeishuSendError(error, this.#signal(signal));
    if (!outcome.ok && outcome.cooldownSec)
      this.#cooldownUntilMs = Date.now() + outcome.cooldownSec * 1000;
    return outcome;
  }
}
