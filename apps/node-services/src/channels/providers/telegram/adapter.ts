import { sleep } from "@linger/service-kit";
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
import {
  parseOutboundProgressCardRef,
  parsePersistedCardRef,
  parseQuestionDeliveryReceiptRef,
  type PersistedCardRef,
} from "./card-state.js";
import {
  formatTelegramDisplayName,
  testTelegramConnection,
  type TelegramTestResult,
} from "./connection.js";
import {
  buildTelegramCardReplyMarkup,
  extractTelegramPairingCode,
  parseTelegramCallbackData,
  splitTelegramPlainText,
  splitTelegramText,
  telegramCardDecisionTag,
} from "./formatting.js";
import {
  downloadTelegramInboundAttachments,
  sendTelegramOutboundMedia,
} from "./media.js";
import {
  computeExponentialBackoffMs,
  extractTelegramBotIdFromToken,
  hasTelegramInboundMedia,
  isValidTelegramBotToken,
  redactTelegramToken,
  TELEGRAM_API_ORIGIN,
  TELEGRAM_AUTH_EXPIRED_SLEEP_MS,
  TELEGRAM_CAPABILITIES,
  TELEGRAM_CONFLICT_BACKOFF_MS,
  TELEGRAM_LONG_POLL_HTTP_TIMEOUT_MS,
  TELEGRAM_LONG_POLL_TIMEOUT_SEC,
  TELEGRAM_MAX_QUOTE_CACHE_ENTRIES,
  TELEGRAM_MAX_TEXT_CHARS,
  TelegramApiError,
  TelegramTransientError,
  telegramApiCall,
  type TelegramCallbackQuery,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramUpdate,
} from "./protocol.js";

export { testTelegramConnection, type TelegramTestResult };

export interface TelegramAdapterOptions {
  readonly bindingId: string;
  readonly botToken: string;
  readonly botId?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly initialCooldownUntilMs?: number;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test-only override for local mock Telegram servers; production always uses https://api.telegram.org. */
  readonly baseOriginOverride?: string;
  readonly longPollTimeoutSec?: number;
  readonly conflictBackoffMs?: number;
  readonly authExpiredSleepMs?: number;
}

interface QuoteEntry {
  readonly id: string;
  readonly messageId: string;
}

interface TrackedInteractiveCard {
  readonly state: PendingCardState;
  readonly messageId: number | undefined;
  readonly selectedCheckboxes: Set<number>;
}

const MAX_HANDLED_CARD_STEPS = 200;

/**
 * Pure-outbound Telegram Bot API long-polling adapter for LingerX Another Me.
 * Enforces single-owner write-once claiming via 6-char pairing codes, private
 * chats only, URL-safe 4096-char splitting, bidirectional media, and native
 * Inline Keyboard decision/approval cards.
 */
export class TelegramBotAdapter implements ChannelAdapter {
  readonly provider = "telegram" as const;
  readonly capabilities = TELEGRAM_CAPABILITIES;

  readonly #bindingId: string;
  readonly #botToken: string;
  readonly #botId: string;
  readonly #baseOrigin: string;
  readonly #allowedOrigin: string | undefined;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #longPollTimeoutSec: number;
  readonly #conflictBackoffMs: number;
  readonly #authExpiredSleepMs: number;

  #remoteUserId: string | undefined;
  #chatId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #updateOffset: number;
  #persistedUpdateOffset: number;
  #cooldownUntilMs: number;
  #conflictUntilMs = 0;
  #authExpired = false;

  readonly #quoteCache = new Map<string, string>();
  readonly #activeCards = new Map<string, TrackedInteractiveCard>();
  readonly #sentCardRefsByKey = new Map<string, PersistedCardRef>();
  readonly #sentCardChunkProgress = new Map<string, number>();
  readonly #handledCardSteps = new Set<string>();
  #persistedCardRef: PersistedCardRef | undefined;

  constructor(options: TelegramAdapterOptions) {
    const token = options.botToken.trim();
    if (!isValidTelegramBotToken(token)) {
      throw new Error("Invalid Telegram bot token");
    }
    this.#bindingId = options.bindingId;
    this.#botToken = token;
    this.#botId = options.botId?.trim() || extractTelegramBotIdFromToken(token);
    this.#baseOrigin = options.baseOriginOverride || TELEGRAM_API_ORIGIN;
    this.#allowedOrigin = options.baseOriginOverride
      ? new URL(options.baseOriginOverride).origin
      : undefined;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#longPollTimeoutSec =
      options.longPollTimeoutSec ?? TELEGRAM_LONG_POLL_TIMEOUT_SEC;
    this.#conflictBackoffMs =
      options.conflictBackoffMs ?? TELEGRAM_CONFLICT_BACKOFF_MS;
    this.#authExpiredSleepMs =
      options.authExpiredSleepMs ?? TELEGRAM_AUTH_EXPIRED_SLEEP_MS;

    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    const savedChatId = options.initialState?.chat_id;
    this.#chatId =
      typeof savedChatId === "string" && savedChatId.trim()
        ? savedChatId.trim()
        : this.#remoteUserId;

    const savedOffset = options.initialState?.update_offset;
    this.#updateOffset =
      typeof savedOffset === "number" &&
      Number.isSafeInteger(savedOffset) &&
      savedOffset >= 0
        ? savedOffset
        : 0;
    this.#persistedUpdateOffset = this.#updateOffset;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;

    const savedQuotes = options.initialState?.quote_cache;
    if (Array.isArray(savedQuotes)) {
      for (const entry of savedQuotes) {
        if (!entry || typeof entry !== "object") continue;
        const id =
          typeof (entry as { id?: unknown }).id === "string"
            ? (entry as { id: string }).id.trim()
            : "";
        const messageId =
          typeof (entry as { messageId?: unknown }).messageId === "string"
            ? (entry as { messageId: string }).messageId.trim()
            : "";
        if (id && messageId) {
          this.#rememberQuote(id, messageId);
        }
      }
    }

    this.#persistedCardRef = parsePersistedCardRef(
      options.initialState?.active_card_ref,
    );

    const hydratedProgressCard = parseOutboundProgressCardRef(
      options.initialState?.outbound_progress,
    );
    if (hydratedProgressCard) {
      this.#rememberSentCardRef(
        hydratedProgressCard.stepKey,
        hydratedProgressCard.ref,
      );
    }

    const hydratedReceipt = parseQuestionDeliveryReceiptRef(
      options.initialState?.pending_question_delivery,
    );
    if (hydratedReceipt) {
      this.#rememberSentCardRef(hydratedReceipt.stepKey, hydratedReceipt.ref);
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
    const tag = telegramCardDecisionTag(card.decisionId);
    const existing = this.#activeCards.get(tag);
    const stepIndex = card.kind === "question" ? card.currentIndex : undefined;
    if (
      existing &&
      existing.state.decisionId === card.decisionId &&
      existing.state.kind === card.kind &&
      existing.state.version === card.version &&
      (card.kind !== "question" ||
        (existing.state.kind === "question" &&
          existing.state.currentIndex === card.currentIndex))
    ) {
      this.#activeCards.set(tag, {
        state: card,
        messageId: existing.messageId,
        selectedCheckboxes: existing.selectedCheckboxes,
      });
      return;
    }

    const stepKey = this.#cardStepKey(card);
    const cachedSentRef = this.#sentCardRefsByKey.get(stepKey);
    const refMatches =
      this.#persistedCardRef &&
      this.#persistedCardRef.decisionId === card.decisionId &&
      (this.#persistedCardRef.kind === undefined ||
        this.#persistedCardRef.kind === card.kind) &&
      (this.#persistedCardRef.version === undefined ||
        this.#persistedCardRef.version === card.version) &&
      (card.kind !== "question" ||
        this.#persistedCardRef.stepIndex === undefined ||
        this.#persistedCardRef.stepIndex === card.currentIndex);

    const maxOptions =
      card.kind === "question"
        ? (card.questions[card.currentIndex]?.options.length ?? 0)
        : 0;
    const restoredSelections = new Set<number>();
    if (refMatches && this.#persistedCardRef?.selectedCheckboxes) {
      for (const idx of this.#persistedCardRef.selectedCheckboxes) {
        if (idx >= 0 && idx < maxOptions) {
          restoredSelections.add(idx);
        }
      }
    }

    const messageId =
      cachedSentRef?.messageId ??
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
    const cachedSentRef = this.#sentCardRefsByKey.get(stepKey);
    const refMatches =
      this.#persistedCardRef &&
      this.#persistedCardRef.decisionId === card.decisionId &&
      (this.#persistedCardRef.kind === undefined ||
        this.#persistedCardRef.kind === card.kind) &&
      (this.#persistedCardRef.version === undefined ||
        this.#persistedCardRef.version === card.version) &&
      (card.kind !== "question" ||
        this.#persistedCardRef.stepIndex === stepIndex);
    const messageId =
      (refMatches ? this.#persistedCardRef?.messageId : undefined) ??
      cachedSentRef?.messageId;
    if (messageId === undefined) {
      return undefined;
    }
    const selectedCheckboxes =
      refMatches && this.#persistedCardRef?.selectedCheckboxes
        ? [...this.#persistedCardRef.selectedCheckboxes]
        : cachedSentRef?.selectedCheckboxes
          ? [...cachedSentRef.selectedCheckboxes]
          : [];
    const activeRef: PersistedCardRef = {
      tag: telegramCardDecisionTag(card.decisionId),
      decisionId: card.decisionId,
      kind: card.kind,
      version: card.version,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      messageId,
      selectedCheckboxes,
    };
    return { active_card_ref: activeRef };
  }

  splitText(markdown: string): readonly string[] {
    return splitTelegramText(markdown, TELEGRAM_MAX_TEXT_CHARS);
  }

  splitPlainText(text: string): readonly string[] {
    return splitTelegramPlainText(text, TELEGRAM_MAX_TEXT_CHARS);
  }

  canSend(): SendPreflight {
    if (this.#authExpired) {
      return {
        ok: false,
        errorCode: "TELEGRAM_UNAUTHORIZED",
        runtimeStatus: "auth_expired",
      };
    }
    const remainingCooldown = this.#cooldownUntilMs - Date.now();
    if (remainingCooldown > 0) {
      return {
        ok: false,
        errorCode: "TELEGRAM_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil(remainingCooldown / 1000),
      };
    }
    if (this.#conflictUntilMs > Date.now()) {
      return {
        ok: false,
        errorCode: "TELEGRAM_CONFLICT",
        runtimeStatus: "conflict",
      };
    }
    if (!this.#remoteUserId || !this.#chatId) {
      return {
        ok: false,
        errorCode: "TELEGRAM_NOT_PAIRED",
      };
    }
    return { ok: true };
  }

  recordInboundMessageId(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined {
    const cleanId = externalId.trim();
    const cleanMsgId = teamHubMessageId.trim();
    if (!cleanId || !cleanMsgId) return undefined;
    if (!this.#rememberQuote(cleanId, cleanMsgId)) return undefined;
    return { quote_cache: this.#quoteCacheSnapshot() };
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    let consecutiveFailures = 0;
    let markedConnected = false;
    let lastReportedErrorCode: string | undefined;
    this.#runSignal = ctx.signal;

    try {
      while (!ctx.signal.aborted) {
        if (isNodeAirgapBlockingOutbound()) {
          return;
        }
        if (this.#authExpired) {
          await this.#sleepImpl(this.#authExpiredSleepMs, ctx.signal).catch(
            () => undefined,
          );
          continue;
        }
        const remainingCooldown = this.#cooldownUntilMs - Date.now();
        if (remainingCooldown > 0) {
          markedConnected = false;
          await this.#sleepImpl(remainingCooldown, ctx.signal).catch(
            () => undefined,
          );
          continue;
        }
        const remainingConflict = this.#conflictUntilMs - Date.now();
        if (remainingConflict > 0) {
          markedConnected = false;
          await this.#sleepImpl(remainingConflict, ctx.signal).catch(
            () => undefined,
          );
          continue;
        }

        try {
          const updates = await telegramApiCall<TelegramUpdate[]>({
            baseOrigin: this.#baseOrigin,
            ...(this.#allowedOrigin
              ? { allowedOrigin: this.#allowedOrigin }
              : {}),
            botToken: this.#botToken,
            method: "getUpdates",
            body: {
              ...(this.#updateOffset > 0 ? { offset: this.#updateOffset } : {}),
              timeout: this.#longPollTimeoutSec,
              allowed_updates: ["message", "callback_query"],
            },
            activityKind: "sync",
            timeoutMs: Math.max(
              TELEGRAM_LONG_POLL_HTTP_TIMEOUT_MS,
              (this.#longPollTimeoutSec + 10) * 1000,
            ),
            abortSignal: ctx.signal,
            fetchImpl: this.#fetchImpl,
          });
          if (ctx.signal.aborted) return;

          consecutiveFailures = 0;
          this.#conflictUntilMs = 0;
          if (!markedConnected) {
            const saved = await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
            });
            if (saved !== false) {
              markedConnected = true;
              lastReportedErrorCode = undefined;
            }
          }

          const list = Array.isArray(updates) ? updates : [];
          for (const update of list) {
            if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;
            const nextOffset =
              typeof update.update_id === "number" &&
              Number.isSafeInteger(update.update_id)
                ? update.update_id + 1
                : this.#updateOffset;
            try {
              await this.#handleUpdate(update, nextOffset, ctx);
            } catch (updateErr) {
              // Persist any earlier updates from this batch that already
              // succeeded while leaving the failing update unacknowledged.
              if (this.#updateOffset !== this.#persistedUpdateOffset) {
                const saved = await ctx.onStatus({
                  runtimeStatus: "connected",
                  errorCode: null,
                  cooldownUntil: null,
                  adapterStatePatch: { update_offset: this.#updateOffset },
                });
                if (saved !== false) {
                  this.#persistedUpdateOffset = this.#updateOffset;
                }
              }
              throw updateErr;
            }
            if (nextOffset > this.#updateOffset) {
              this.#updateOffset = nextOffset;
            }
          }

          if (this.#updateOffset !== this.#persistedUpdateOffset) {
            const saved = await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
              adapterStatePatch: { update_offset: this.#updateOffset },
            });
            if (saved !== false) {
              this.#persistedUpdateOffset = this.#updateOffset;
              markedConnected = true;
              lastReportedErrorCode = undefined;
            }
          }
        } catch (err) {
          if (ctx.signal.aborted || err instanceof AirgapBlockedError) return;

          if (err instanceof TelegramApiError) {
            if (err.httpStatus === 401 || err.errorCode === 401) {
              this.#authExpired = true;
              markedConnected = false;
              consecutiveFailures = 0;
              this.#logger.log("warn", "channels.telegram_unauthorized", {
                binding_id: this.#bindingId,
              });
              const saved = await ctx.onStatus({
                runtimeStatus: "auth_expired",
                errorCode: "TELEGRAM_UNAUTHORIZED",
              });
              lastReportedErrorCode =
                saved !== false ? "TELEGRAM_UNAUTHORIZED" : undefined;
              await this.#sleepImpl(this.#authExpiredSleepMs, ctx.signal).catch(
                () => undefined,
              );
              continue;
            }
            if (err.httpStatus === 409 || err.errorCode === 409) {
              this.#conflictUntilMs = Date.now() + this.#conflictBackoffMs;
              markedConnected = false;
              consecutiveFailures = 0;
              this.#logger.log("warn", "channels.telegram_poll_conflict", {
                binding_id: this.#bindingId,
              });
              const saved = await ctx.onStatus({
                runtimeStatus: "conflict",
                errorCode: "TELEGRAM_CONFLICT",
              });
              lastReportedErrorCode =
                saved !== false ? "TELEGRAM_CONFLICT" : undefined;
              await this.#sleepImpl(this.#conflictBackoffMs, ctx.signal).catch(
                () => undefined,
              );
              continue;
            }
            if (err.httpStatus === 429 || err.errorCode === 429) {
              const retrySec = Math.max(err.retryAfterSec ?? 15, 1);
              this.#cooldownUntilMs = Date.now() + retrySec * 1000;
              markedConnected = false;
              consecutiveFailures = 0;
              const saved = await ctx.onStatus({
                runtimeStatus: "cooldown",
                errorCode: "TELEGRAM_RATE_LIMITED",
                cooldownUntil: new Date(this.#cooldownUntilMs).toISOString(),
              });
              lastReportedErrorCode =
                saved !== false ? "TELEGRAM_RATE_LIMITED" : undefined;
              await this.#sleepImpl(retrySec * 1000, ctx.signal).catch(
                () => undefined,
              );
              continue;
            }
          }

          if (
            err instanceof TelegramTransientError &&
            err.retryAfterSec !== undefined
          ) {
            const retrySec = Math.max(err.retryAfterSec, 1);
            this.#cooldownUntilMs = Date.now() + retrySec * 1000;
            markedConnected = false;
            consecutiveFailures = 0;
            const saved = await ctx.onStatus({
              runtimeStatus: "cooldown",
              errorCode: "TELEGRAM_RATE_LIMITED",
              cooldownUntil: new Date(this.#cooldownUntilMs).toISOString(),
            });
            lastReportedErrorCode =
              saved !== false ? "TELEGRAM_RATE_LIMITED" : undefined;
            await this.#sleepImpl(retrySec * 1000, ctx.signal).catch(
              () => undefined,
            );
            continue;
          }

          consecutiveFailures += 1;
          markedConnected = false;
          const delayMs = computeExponentialBackoffMs(consecutiveFailures);
          this.#logger.log("warn", "channels.telegram_poll_error", {
            binding_id: this.#bindingId,
            failures: consecutiveFailures,
            backoff_ms: delayMs,
            error: redactTelegramToken(String(err), this.#botToken),
          });
          if (lastReportedErrorCode !== "TELEGRAM_NETWORK_ERROR") {
            const saved = await ctx.onStatus({
              runtimeStatus: "error",
              errorCode: "TELEGRAM_NETWORK_ERROR",
            });
            if (saved !== false) {
              lastReportedErrorCode = "TELEGRAM_NETWORK_ERROR";
            }
          }
          await this.#sleepImpl(delayMs, ctx.signal).catch(() => undefined);
        }
      }
    } finally {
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

  #scopedMessageId(chatId: string, messageId: number): string {
    return `${this.#botId}:${chatId}:${String(messageId)}`;
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    const signal = this.#resolveSignal(message.signal);
    const blocked = this.#preflightSend(signal);
    if (blocked) return blocked;
    const chunks =
      message.text.length > TELEGRAM_MAX_TEXT_CHARS
        ? splitTelegramPlainText(message.text, TELEGRAM_MAX_TEXT_CHARS)
        : [message.text];

    let patch: Record<string, unknown> | undefined;
    let sentMessageId: number | undefined;
    let sentAtMs: number | undefined;
    for (const chunk of chunks) {
      const chunkBlocked = this.#preflightSend(signal);
      if (chunkBlocked) return chunkBlocked;
      const outcome = await this.#sendTextMessage(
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
      if (typeof outcome.sentMessageId === "number") {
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
      card.text.length > TELEGRAM_MAX_TEXT_CHARS
        ? splitTelegramPlainText(card.text, TELEGRAM_MAX_TEXT_CHARS)
        : [card.text];
    const markup = buildTelegramCardReplyMarkup(card.state);
    const stepKey = this.#cardStepKey(card.state);
    const savedProgress = this.#sentCardChunkProgress.get(stepKey) ?? 0;
    const startIdx = Math.min(Math.max(0, savedProgress), chunks.length - 1);

    let patch: Record<string, unknown> | undefined;
    let sentMessageId: number | undefined;
    let sentAtMs: number | undefined;
    for (let i = startIdx; i < chunks.length; i += 1) {
      const chunkBlocked = this.#preflightSend(signal);
      if (chunkBlocked) return chunkBlocked;
      const isLast = i === chunks.length - 1;
      const outcome = await this.#sendTextMessage(
        chunks[i]!,
        card.roomSeq,
        card.teamHubMessageId,
        isLast ? markup : undefined,
        signal,
      );
      if (!outcome.ok) {
        if (i > 0) {
          this.#rememberSentCardChunkProgress(stepKey, i);
        }
        return outcome;
      }
      if (outcome.adapterStatePatch) {
        patch = { ...patch, ...outcome.adapterStatePatch };
      }
      if (!isLast) {
        this.#rememberSentCardChunkProgress(stepKey, i + 1);
      } else {
        this.#sentCardChunkProgress.delete(stepKey);
        if (outcome.sentAtMs !== undefined) {
          sentAtMs = outcome.sentAtMs;
        }
        const tag = telegramCardDecisionTag(card.state.decisionId);
        const messageId =
          typeof outcome.sentMessageId === "number"
            ? outcome.sentMessageId
            : undefined;
        sentMessageId = messageId;
        const stepIndex =
          card.state.kind === "question" ? card.state.currentIndex : undefined;
        const sentRef: PersistedCardRef = {
          tag,
          decisionId: card.state.decisionId,
          kind: card.state.kind,
          version: card.state.version,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          selectedCheckboxes: [],
        };
        this.#rememberSentCardRef(stepKey, sentRef);
        if (!card.deferActivation) {
          this.#activeCards.clear();
          this.#activeCards.set(tag, {
            state: card.state,
            messageId,
            selectedCheckboxes: new Set<number>(),
          });
          this.#persistedCardRef = sentRef;
        }
        patch = {
          ...patch,
          active_card_ref: sentRef,
        };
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
      const sent = await sendTelegramOutboundMedia({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        chatId: this.#chatId!,
        media,
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
      const patch =
        media.teamHubMessageId && typeof sent?.message_id === "number"
          ? this.recordInboundMessageId(
              this.#scopedMessageId(this.#chatId!, sent.message_id),
              media.teamHubMessageId,
            )
          : undefined;
      return {
        ok: true,
        ...(patch ? { adapterStatePatch: patch } : {}),
      };
    } catch (err) {
      return this.#mapSendError(
        err,
        media.roomSeq,
        "channels.telegram_media_send_failed",
        signal,
      );
    }
  }

  async setTyping(active: boolean, callSignal?: AbortSignal): Promise<void> {
    const signal = this.#resolveSignal(callSignal);
    if (
      !active ||
      !this.#chatId ||
      this.#authExpired ||
      signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    try {
      await telegramApiCall<boolean>({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        method: "sendChatAction",
        body: {
          chat_id: this.#chatId,
          action: "typing",
        },
        activityKind: "sync",
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Typing indicator is best-effort.
    }
  }

  async #sendTextMessage(
    text: string,
    roomSeq: number,
    teamHubMessageId: string | undefined,
    replyMarkup?: TelegramInlineKeyboardMarkup,
    signal?: AbortSignal,
  ): Promise<SendOutcome> {
    try {
      const sent = await telegramApiCall<TelegramMessage>({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        method: "sendMessage",
        body: {
          chat_id: this.#chatId,
          text,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        },
        activityKind: "text",
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
      const sentMessageId =
        typeof sent?.message_id === "number" ? sent.message_id : undefined;
      const sentAtMs =
        typeof sent?.date === "number" && sent.date > 0
          ? sent.date * 1000
          : undefined;
      const patch =
        teamHubMessageId && sentMessageId !== undefined && this.#chatId
          ? this.recordInboundMessageId(
              this.#scopedMessageId(this.#chatId, sentMessageId),
              teamHubMessageId,
            )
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
        "channels.telegram_send_failed",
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
      return {
        ok: false,
        retryable: false,
        errorCode: "AIRGAP_BLOCKED",
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        retryable: false,
        errorCode: "CHANNEL_ABORTED",
      };
    }
    if (err instanceof TelegramApiError) {
      if (err.httpStatus === 401 || err.errorCode === 401) {
        this.#authExpired = true;
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          errorCode: "TELEGRAM_UNAUTHORIZED",
          runtimeStatus: "auth_expired",
        };
      }
      if (err.httpStatus === 429 || err.errorCode === 429) {
        const retrySec = Math.max(err.retryAfterSec ?? 15, 1);
        this.#cooldownUntilMs = Date.now() + retrySec * 1000;
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          errorCode: "TELEGRAM_RATE_LIMITED",
          runtimeStatus: "cooldown",
          cooldownSec: retrySec,
        };
      }
      if (err.httpStatus === 409 || err.errorCode === 409) {
        this.#conflictUntilMs = Date.now() + this.#conflictBackoffMs;
        return {
          ok: false,
          retryable: false,
          permanentRejection: false,
          errorCode: "TELEGRAM_CONFLICT",
          runtimeStatus: "conflict",
        };
      }
      if (err.httpStatus === 403 || err.errorCode === 403) {
        return {
          ok: false,
          retryable: false,
          permanentRejection: true,
          errorCode: "TELEGRAM_BOT_BLOCKED",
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
          errorCode: "TELEGRAM_SEND_REJECTED",
        };
      }
    }
    this.#logger.log("warn", logEvent, {
      binding_id: this.#bindingId,
      room_seq: roomSeq,
      error: redactTelegramToken(String(err), this.#botToken),
    });
    return {
      ok: false,
      retryable: true,
      errorCode: "TELEGRAM_NETWORK_ERROR",
    };
  }

  async #handleUpdate(
    update: TelegramUpdate,
    nextOffset: number,
    ctx: AdapterRunContext,
  ): Promise<void> {
    if (update.callback_query) {
      await this.#handleCallbackQuery(update.callback_query, nextOffset, ctx);
      return;
    }
    if (update.message) {
      await this.#handleMessage(update.message, nextOffset, ctx);
    }
  }

  async #handleMessage(
    msg: TelegramMessage,
    nextOffset: number,
    ctx: AdapterRunContext,
  ): Promise<void> {
    // Strictly private DMs only; never respond in groups, supergroups, or channels.
    if (msg.chat?.type !== "private") return;
    if (!msg.from || msg.from.is_bot) return;

    const senderId = String(msg.from.id);
    const chatId = String(msg.chat.id);
    const hasMedia = hasTelegramInboundMedia(msg);
    const isPlainTextMessage = typeof msg.text === "string" && !hasMedia;
    const text = (msg.text ?? msg.caption ?? "").trim();

    // Unbound state: only accept a valid 6-char owner pairing code from plain text to write-once claim ownership.
    if (!this.#remoteUserId) {
      const code = isPlainTextMessage
        ? extractTelegramPairingCode(msg.text)
        : undefined;
      if (!code || !ctx.onClaimPairing) {
        // Silent drop: never leak any Room, Agent, or LingerX details to unverified senders.
        return;
      }
      const outcome = await ctx.onClaimPairing({
        senderExternalId: senderId,
        code,
        remoteDisplayName: formatTelegramDisplayName(msg.from),
        adapterStatePatch: {
          chat_id: chatId,
          update_offset: nextOffset,
        },
      });
      if (outcome.claimed) {
        this.#remoteUserId = outcome.remoteUserId || senderId;
        this.#chatId = chatId;
        this.#persistedUpdateOffset = nextOffset;
        const greetingSignal = this.#resolveSignal(ctx.signal);
        if (!this.#preflightSend(greetingSignal)) {
          const authorized = ctx.verifyBindingActive
            ? await ctx.verifyBindingActive(greetingSignal).catch(() => false)
            : true;
          if (authorized && !this.#preflightSend(greetingSignal)) {
            await this.#sendTextMessage(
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

    // Bound state: strictly enforce single-owner isolation with zero information leak.
    if (senderId !== this.#remoteUserId) {
      return;
    }
    this.#chatId = chatId;

    const attachments = await downloadTelegramInboundAttachments({
      bindingId: this.#bindingId,
      baseOrigin: this.#baseOrigin,
      ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
      botToken: this.#botToken,
      message: msg,
      logger: this.#logger,
      fetchImpl: this.#fetchImpl,
      abortSignal: ctx.signal,
    });
    if (!text && attachments.length === 0) return;

    let contextMessageIds: string[] | undefined;
    let quotedText: string | undefined;
    if (msg.reply_to_message) {
      const replyRawId = String(msg.reply_to_message.message_id);
      const replyScopedId = this.#scopedMessageId(
        chatId,
        msg.reply_to_message.message_id,
      );
      const cachedTeamHubId =
        this.#quoteCache.get(replyScopedId) ?? this.#quoteCache.get(replyRawId);
      if (cachedTeamHubId) {
        contextMessageIds = [cachedTeamHubId];
      }
      const fallbackText =
        msg.reply_to_message.text?.trim() ||
        msg.reply_to_message.caption?.trim() ||
        msg.reply_to_message.document?.file_name?.trim();
      if (fallbackText) {
        quotedText = fallbackText;
      }
    }

    const persisted = await ctx.onInbound({
      externalId: this.#scopedMessageId(chatId, msg.message_id),
      senderExternalId: senderId,
      text,
      hasMedia,
      allowTextDecisionReply: isPlainTextMessage,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(contextMessageIds ? { contextMessageIds } : {}),
      ...(quotedText ? { quotedText } : {}),
      receivedAtMs:
        typeof msg.date === "number" && msg.date > 0
          ? msg.date * 1000
          : Date.now(),
      ...(typeof msg.date === "number" && msg.date > 0
        ? { providerTimestampMs: msg.date * 1000 }
        : {}),
      adapterStatePatch: {
        chat_id: chatId,
        update_offset: nextOffset,
      },
    });
    if (persisted) {
      this.#persistedUpdateOffset = nextOffset;
    }
  }

  async #handleCallbackQuery(
    cbq: TelegramCallbackQuery,
    nextOffset: number,
    ctx: AdapterRunContext,
  ): Promise<void> {
    const senderId = String(cbq.from?.id ?? "");
    const chat = cbq.message?.chat;
    // Reject unauthorized or non-private callback queries silently (answer with empty payload to avoid spinner).
    if (
      !this.#remoteUserId ||
      senderId !== this.#remoteUserId ||
      chat?.type !== "private"
    ) {
      await this.#answerCallbackQueryBestEffort(cbq.id, undefined, ctx.signal);
      return;
    }
    const chatId = String(chat.id);
    this.#chatId = chatId;
    const cbqMessageId = cbq.message?.message_id;

    const parsed = parseTelegramCallbackData(cbq.data);
    if (!parsed) {
      await this.#answerCallbackQueryBestEffort(cbq.id, undefined, ctx.signal);
      return;
    }

    const tracked = this.#activeCards.get(parsed.tag);
    const ref =
      this.#persistedCardRef?.tag === parsed.tag
        ? this.#persistedCardRef
        : undefined;
    const decisionId = tracked?.state.decisionId ?? ref?.decisionId;

    // Verify the callback belongs to the exact currently active Telegram card
    // message, card kind, version, and question step so an older button sharing
    // the same decisionId tag never mutates or deletes a newer question step.
    const expectedMessageId = tracked?.messageId ?? ref?.messageId;
    const activeKind = tracked?.state.kind ?? ref?.kind;
    const activeVersion = tracked?.state.version ?? ref?.version;
    const activeStepIndex =
      tracked?.state.kind === "question"
        ? tracked.state.currentIndex
        : ref?.stepIndex;

    const messageMatches =
      expectedMessageId !== undefined &&
      cbqMessageId !== undefined &&
      cbqMessageId === expectedMessageId;
    const targetMatches =
      parsed.kind === "approval"
        ? activeKind === "approval" &&
          activeVersion !== undefined &&
          activeVersion === parsed.version
        : activeKind === "question" &&
          activeVersion !== undefined &&
          activeVersion === parsed.version &&
          activeStepIndex !== undefined &&
          activeStepIndex === parsed.stepIndex;

    if (!decisionId || !messageMatches || !targetMatches) {
      await this.#answerCallbackQueryBestEffort(
        cbq.id,
        "This prompt is no longer active.",
        ctx.signal,
      );
      if (cbqMessageId !== undefined) {
        await this.#editReplyMarkupBestEffort(
          chatId,
          cbqMessageId,
          { inline_keyboard: [] },
          ctx.signal,
        );
      }
      return;
    }

    if (parsed.kind === "checkbox_toggle") {
      if (
        !tracked ||
        tracked.state.kind !== "question" ||
        tracked.state.version !== parsed.version ||
        tracked.state.currentIndex !== parsed.stepIndex
      ) {
        await this.#answerCallbackQueryBestEffort(
          cbq.id,
          "This prompt is no longer active.",
          ctx.signal,
        );
        return;
      }
      const currentQuestion = tracked.state.questions[parsed.stepIndex];
      if (
        !currentQuestion ||
        parsed.optionIndex >= currentQuestion.options.length
      ) {
        await this.#answerCallbackQueryBestEffort(
          cbq.id,
          undefined,
          ctx.signal,
        );
        return;
      }
      const nextSelections = new Set(tracked.selectedCheckboxes);
      if (nextSelections.has(parsed.optionIndex)) {
        nextSelections.delete(parsed.optionIndex);
      } else {
        nextSelections.add(parsed.optionIndex);
      }
      const sortedSelections = [...nextSelections].sort((a, b) => a - b);
      const nextRef: PersistedCardRef = {
        tag: parsed.tag,
        decisionId,
        kind: "question",
        version: tracked.state.version,
        stepIndex: parsed.stepIndex,
        messageId: cbqMessageId,
        selectedCheckboxes: sortedSelections,
      };
      // Persist checkbox selection and offset BEFORE mutating local state or
      // advancing updateOffset; retry the same update on persistence failure.
      const saved = await ctx.onStatus({
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        adapterStatePatch: {
          chat_id: chatId,
          update_offset: nextOffset,
          active_card_ref: nextRef,
        },
      });
      if (saved === false) {
        throw new TelegramTransientError(
          "Failed to persist Telegram checkbox selection",
        );
      }
      tracked.selectedCheckboxes.clear();
      for (const idx of nextSelections) {
        tracked.selectedCheckboxes.add(idx);
      }
      this.#persistedCardRef = nextRef;
      this.#persistedUpdateOffset = nextOffset;
      await this.#answerCallbackQueryBestEffort(cbq.id, undefined, ctx.signal);
      const updatedMarkup = buildTelegramCardReplyMarkup(
        tracked.state,
        tracked.selectedCheckboxes,
      );
      if (updatedMarkup) {
        await this.#editReplyMarkupBestEffort(
          chatId,
          cbqMessageId,
          updatedMarkup,
          ctx.signal,
        );
      }
      return;
    }

    if (!ctx.onCardAction) {
      await this.#answerCallbackQueryBestEffort(cbq.id, undefined, ctx.signal);
      return;
    }

    let answerText: string;
    let casKey: string;
    if (parsed.kind === "approval") {
      answerText = parsed.approve ? "1" : "2";
      casKey = `ap:${decisionId}:${String(parsed.version)}`;
    } else if (parsed.kind === "radio") {
      answerText = String(parsed.optionIndex + 1);
      casKey = `q:${decisionId}:${String(parsed.version)}:${String(parsed.stepIndex)}`;
    } else {
      const selected = tracked
        ? [...tracked.selectedCheckboxes].sort((a, b) => a - b)
        : ref?.selectedCheckboxes
          ? [...ref.selectedCheckboxes].sort((a, b) => a - b)
          : [];
      if (selected.length === 0) {
        await this.#answerCallbackQueryBestEffort(
          cbq.id,
          "Select at least one option first.",
          ctx.signal,
        );
        return;
      }
      answerText = selected.map((idx) => String(idx + 1)).join(",");
      casKey = `q:${decisionId}:${String(parsed.version)}:${String(parsed.stepIndex)}`;
    }

    // Local CAS prevents double-tap race before TeamHub responds.
    if (this.#handledCardSteps.has(casKey)) {
      await this.#answerCallbackQueryBestEffort(
        cbq.id,
        "Already submitted.",
        ctx.signal,
      );
      return;
    }
    this.#rememberHandledCardStep(casKey);

    // Immediately acknowledge callback_query so Telegram clears the button spinner right away.
    await this.#answerCallbackQueryBestEffort(cbq.id, undefined, ctx.signal);

    const outcome = await ctx.onCardAction({
      externalId: `cbq:${this.#botId}:${cbq.id}`,
      senderExternalId: senderId,
      decisionId,
      expectedVersion: parsed.version,
      ...(parsed.kind !== "approval" ? { stepIndex: parsed.stepIndex } : {}),
      answerText,
      adapterStatePatch: {
        chat_id: chatId,
        update_offset: nextOffset,
      },
    });

    if (outcome === "error") {
      this.#handledCardSteps.delete(casKey);
      throw new TelegramTransientError(
        "Pending card action failed transiently",
      );
    }

    if (outcome === "next_question") {
      this.#persistedUpdateOffset = nextOffset;
    }
    if (
      outcome === "submitted" ||
      outcome === "next_question" ||
      outcome === "stale" ||
      outcome === "invalid"
    ) {
      await this.#editReplyMarkupBestEffort(
        chatId,
        cbqMessageId,
        { inline_keyboard: [] },
        ctx.signal,
      );
    }
    if (
      outcome === "submitted" ||
      outcome === "stale" ||
      outcome === "invalid"
    ) {
      // Only clear local card tracking if the current active card still matches
      // the exact decision, step/version, and messageId that just completed.
      const currentTracked = this.#activeCards.get(parsed.tag);
      const trackedMatchesHandled =
        currentTracked &&
        currentTracked.state.decisionId === decisionId &&
        currentTracked.messageId === cbqMessageId &&
        currentTracked.state.version === parsed.version &&
        (parsed.kind === "approval"
          ? currentTracked.state.kind === "approval"
          : currentTracked.state.kind === "question" &&
            currentTracked.state.currentIndex === parsed.stepIndex);
      if (trackedMatchesHandled) {
        this.#activeCards.delete(parsed.tag);
      }

      const currentRef = this.#persistedCardRef;
      const refMatchesHandled =
        currentRef &&
        currentRef.tag === parsed.tag &&
        currentRef.decisionId === decisionId &&
        currentRef.messageId === cbqMessageId &&
        currentRef.version === parsed.version &&
        (parsed.kind === "approval"
          ? currentRef.kind === "approval"
          : currentRef.kind === "question" &&
            currentRef.stepIndex === parsed.stepIndex);
      if (refMatchesHandled) {
        this.#persistedCardRef = undefined;
      }
    }
  }

  async #answerCallbackQueryBestEffort(
    callbackQueryId: string,
    text?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!callbackQueryId || signal?.aborted || isNodeAirgapBlockingOutbound()) {
      return;
    }
    try {
      await telegramApiCall<boolean>({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        method: "answerCallbackQuery",
        body: {
          callback_query_id: callbackQueryId,
          ...(text ? { text } : {}),
        },
        activityKind: "sync",
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort acknowledgement.
    }
  }

  async #editReplyMarkupBestEffort(
    chatId: string,
    messageId: number,
    replyMarkup: TelegramInlineKeyboardMarkup,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || isNodeAirgapBlockingOutbound()) return;
    try {
      await telegramApiCall<unknown>({
        baseOrigin: this.#baseOrigin,
        ...(this.#allowedOrigin ? { allowedOrigin: this.#allowedOrigin } : {}),
        botToken: this.#botToken,
        method: "editMessageReplyMarkup",
        body: {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: replyMarkup,
        },
        activityKind: "sync",
        ...(signal ? { abortSignal: signal } : {}),
        fetchImpl: this.#fetchImpl,
      });
    } catch {
      // Best-effort keyboard cleanup.
    }
  }

  #rememberQuote(externalId: string, teamHubMessageId: string): boolean {
    if (this.#quoteCache.get(externalId) === teamHubMessageId) return false;
    this.#quoteCache.delete(externalId);
    this.#quoteCache.set(externalId, teamHubMessageId);
    while (this.#quoteCache.size > TELEGRAM_MAX_QUOTE_CACHE_ENTRIES) {
      const oldest = this.#quoteCache.keys().next().value;
      if (oldest === undefined) break;
      this.#quoteCache.delete(oldest);
    }
    return true;
  }

  #quoteCacheSnapshot(): QuoteEntry[] {
    const out: QuoteEntry[] = [];
    for (const [id, messageId] of this.#quoteCache) {
      out.push({ id, messageId });
    }
    return out;
  }

  #cardStepKey(state: PendingCardState): string {
    const step = state.kind === "question" ? String(state.currentIndex) : "ap";
    return `${state.decisionId}:${String(state.version)}:${step}`;
  }

  #rememberSentCardRef(key: string, ref: PersistedCardRef): void {
    this.#sentCardRefsByKey.delete(key);
    this.#sentCardRefsByKey.set(key, ref);
    while (this.#sentCardRefsByKey.size > 50) {
      const oldest = this.#sentCardRefsByKey.keys().next().value;
      if (oldest === undefined) break;
      this.#sentCardRefsByKey.delete(oldest);
    }
  }

  #rememberSentCardChunkProgress(key: string, sentChunks: number): void {
    this.#sentCardChunkProgress.delete(key);
    this.#sentCardChunkProgress.set(key, sentChunks);
    while (this.#sentCardChunkProgress.size > 50) {
      const oldest = this.#sentCardChunkProgress.keys().next().value;
      if (oldest === undefined) break;
      this.#sentCardChunkProgress.delete(oldest);
    }
  }

  #rememberHandledCardStep(key: string): void {
    this.#handledCardSteps.delete(key);
    this.#handledCardSteps.add(key);
    while (this.#handledCardSteps.size > MAX_HANDLED_CARD_STEPS) {
      const oldest = this.#handledCardSteps.values().next().value;
      if (oldest === undefined) break;
      this.#handledCardSteps.delete(oldest);
    }
  }
}
