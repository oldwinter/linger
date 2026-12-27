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
import { computeJitteredBackoffMs } from "../../channel-resilience-lingerx.js";
import type {
  AdapterRunContext,
  ChannelAdapter,
  InboundChannelAttachment,
  InboundChannelMessage,
  OutboundChannelCard,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../../adapter.js";
import {
  assertSafeSelfHostedUrl,
  SelfHostedUrlError,
  type SelfHostedLookup,
} from "../selfhosted-url.js";
import {
  extractMatrixPairingCode,
  isMatrixDirectRoom,
  MATRIX_CAPABILITIES,
  MATRIX_MAX_TEXT_CHARS,
  MatrixApiError,
  MatrixPermanentError,
  MatrixPreSendBlockedError,
  safeMatrixFormattedBody,
  splitMatrixMarkdown,
  type MatrixRoomEvent,
  type MatrixSyncResponse,
} from "./protocol.js";
import {
  matrixDownloadMedia,
  matrixSendEvent,
  matrixSync,
  matrixUploadMedia,
  matrixWhoAmI,
} from "./rest.js";

const MATRIX_MAX_COMPLETED_EVENTS = 2_000;
const MATRIX_MAX_RETRY_ATTEMPTS = 2_000;

export interface MatrixAdapterOptions {
  readonly bindingId: string;
  readonly homeserverUrl: string;
  readonly accessToken: string;
  readonly allowPrivateNetwork?: boolean;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly lookupImpl?: SelfHostedLookup;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly nowMs?: () => number;
}

interface QueuedEvent {
  readonly roomId: string;
  readonly event: MatrixRoomEvent;
  readonly state: readonly MatrixRoomEvent[];
}

export class MatrixAdapter implements ChannelAdapter {
  readonly provider = "matrix" as const;
  readonly capabilities = MATRIX_CAPABILITIES;
  readonly #bindingId: string;
  readonly #homeserverUrl: string;
  #accessToken: string;
  readonly #allowPrivateNetwork: boolean;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch | undefined;
  readonly #lookupImpl: SelfHostedLookup | undefined;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  #botUserId = "";
  #remoteUserId: string | undefined;
  #roomId: string | undefined;
  #syncSince: string | undefined;
  readonly #directRoomIds = new Set<string>();
  #runSignal: AbortSignal | undefined;
  #offAirgap: (() => void) | undefined;
  readonly #inFlight = new Set<string>();
  readonly #completed = new Set<string>();
  readonly #retryAttempts = new Map<string, number>();

  constructor(options: MatrixAdapterOptions) {
    this.#bindingId = options.bindingId;
    this.#homeserverUrl = assertSafeSelfHostedUrl(
      options.homeserverUrl,
      options.allowPrivateNetwork,
    );
    this.#accessToken = options.accessToken.trim();
    this.#allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl;
    this.#lookupImpl = options.lookupImpl;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#remoteUserId =
      typeof options.remoteUserId === "string" && options.remoteUserId.trim()
        ? options.remoteUserId.trim()
        : undefined;
    const state = options.initialState ?? {};
    this.#syncSince =
      typeof state.sync_since === "string" && state.sync_since.trim()
        ? state.sync_since.trim()
        : undefined;
    this.#roomId =
      typeof state.room_id === "string" && state.room_id.trim()
        ? state.room_id.trim()
        : undefined;
  }

  canSend(): SendPreflight {
    return isNodeAirgapBlockingOutbound()
      ? { ok: false, errorCode: "AIRGAP_BLOCKED" }
      : this.#remoteUserId && this.#roomId
        ? { ok: true }
        : { ok: false, errorCode: "MATRIX_NOT_PAIRED" };
  }
  getConnectionGeneration(): number {
    return 0;
  }
  getRateLimitGeneration(): number {
    return 0;
  }
  formatText(markdown: string): string {
    return markdown;
  }
  splitText(markdown: string): readonly string[] {
    return splitMatrixMarkdown(markdown, MATRIX_MAX_TEXT_CHARS);
  }
  splitPlainText(text: string): readonly string[] {
    return splitMatrixMarkdown(text, MATRIX_MAX_TEXT_CHARS);
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    const controller = new AbortController();
    const abort = () => {
      if (!controller.signal.aborted)
        controller.abort(new AirgapBlockedError("Matrix adapter stopped."));
    };
    this.#offAirgap = onNodeAirgapChange((enabled) => {
      if (enabled) abort();
    });
    if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) abort();
    else ctx.signal.addEventListener("abort", abort, { once: true });
    this.#runSignal = controller.signal;
    let consecutiveFailures = 0;
    let markedConnected = false;
    try {
      while (
        !controller.signal.aborted &&
        !ctx.signal.aborted &&
        !isNodeAirgapBlockingOutbound()
      ) {
        try {
          if (!this.#botUserId) {
            const me = await matrixWhoAmI({
              homeserverUrl: this.#homeserverUrl,
              accessToken: this.#accessToken,
              allowPrivateNetwork: this.#allowPrivateNetwork,
              abortSignal: controller.signal,
              fetchImpl: this.#fetchImpl,
              ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            });
            this.#botUserId = me.user_id;
          }
          if (!this.#syncSince) {
            const first = await matrixSync({
              homeserverUrl: this.#homeserverUrl,
              accessToken: this.#accessToken,
              allowPrivateNetwork: this.#allowPrivateNetwork,
              timeoutMs: 0,
              filter: { room: { timeline: { limit: 0 } } },
              abortSignal: controller.signal,
              fetchImpl: this.#fetchImpl,
              ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            });
            this.#updateAccountData(first);
            const processed = await this.#processSync(
              first,
              ctx,
              controller.signal,
            );
            if (processed) {
              consecutiveFailures = 0;
              this.#syncSince = first.next_batch;
              if (this.#syncSince) {
                this.#retryAttempts.clear();
                await ctx.onStatus({
                  runtimeStatus: "connected",
                  errorCode: null,
                  cooldownUntil: null,
                  adapterStatePatch: { sync_since: this.#syncSince },
                });
                markedConnected = true;
              }
            } else {
              if (
                controller.signal.aborted ||
                ctx.signal.aborted ||
                isNodeAirgapBlockingOutbound()
              ) {
                return;
              }
              consecutiveFailures += 1;
              const backoffMs = computeJitteredBackoffMs({
                attempt: consecutiveFailures,
                baseMs: 1_000,
                maxMs: 30_000,
                random: this.#randomImpl,
              });
              this.#logger.log(
                "warn",
                "channels.matrix_inbound_retry_backoff",
                {
                  binding_id: this.#bindingId,
                  failures: consecutiveFailures,
                  backoff_ms: backoffMs,
                },
              );
              await this.#sleepImpl(backoffMs, controller.signal).catch(
                () => undefined,
              );
              continue;
            }
          }
          if (!markedConnected) {
            await ctx.onStatus({
              runtimeStatus: "connected",
              errorCode: null,
              cooldownUntil: null,
            });
            markedConnected = true;
          }
          while (
            !controller.signal.aborted &&
            !ctx.signal.aborted &&
            !isNodeAirgapBlockingOutbound()
          ) {
            const response = await matrixSync({
              homeserverUrl: this.#homeserverUrl,
              accessToken: this.#accessToken,
              allowPrivateNetwork: this.#allowPrivateNetwork,
              ...(this.#syncSince ? { since: this.#syncSince } : {}),
              timeoutMs: 30_000,
              abortSignal: controller.signal,
              fetchImpl: this.#fetchImpl,
              ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            });
            const processed = await this.#processSync(
              response,
              ctx,
              controller.signal,
            );
            if (processed) {
              consecutiveFailures = 0;
              if (response.next_batch) {
                this.#syncSince = response.next_batch;
                this.#retryAttempts.clear();
                await ctx.onStatus({
                  runtimeStatus: "connected",
                  errorCode: null,
                  cooldownUntil: null,
                  adapterStatePatch: { sync_since: this.#syncSince },
                });
                markedConnected = true;
              } else if (!markedConnected) {
                await ctx.onStatus({
                  runtimeStatus: "connected",
                  errorCode: null,
                  cooldownUntil: null,
                });
                markedConnected = true;
              }
            } else {
              if (
                controller.signal.aborted ||
                ctx.signal.aborted ||
                isNodeAirgapBlockingOutbound()
              ) {
                break;
              }
              consecutiveFailures += 1;
              const backoffMs = computeJitteredBackoffMs({
                attempt: consecutiveFailures,
                baseMs: 1_000,
                maxMs: 30_000,
                random: this.#randomImpl,
              });
              this.#logger.log(
                "warn",
                "channels.matrix_inbound_retry_backoff",
                {
                  binding_id: this.#bindingId,
                  failures: consecutiveFailures,
                  backoff_ms: backoffMs,
                },
              );
              await this.#sleepImpl(backoffMs, controller.signal).catch(
                () => undefined,
              );
            }
          }
        } catch (error) {
          if (
            controller.signal.aborted ||
            ctx.signal.aborted ||
            isNodeAirgapBlockingOutbound() ||
            error instanceof AirgapBlockedError
          )
            return;
          if (error instanceof SelfHostedUrlError) {
            this.#clearRuntimeState();
            await ctx.onStatus({
              runtimeStatus: "error",
              errorCode: error.errorCode,
              cooldownUntil: null,
            });
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) return resolve();
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return;
          }
          if (error instanceof MatrixPermanentError) {
            this.#clearRuntimeState();
            await ctx.onStatus({
              runtimeStatus:
                error.errorCode === "MATRIX_AUTH_EXPIRED"
                  ? "auth_expired"
                  : "error",
              errorCode: error.errorCode,
              cooldownUntil: null,
            });
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) return resolve();
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return;
          }
          const isAuthError =
            error instanceof MatrixApiError &&
            (error.httpStatus === 401 || error.httpStatus === 403);
          if (isAuthError) {
            await ctx.onStatus({
              runtimeStatus: "auth_expired",
              errorCode: "MATRIX_AUTH_EXPIRED",
              cooldownUntil: null,
            });
            this.#logger.log("warn", "channels.matrix_sync_failed", {
              binding_id: this.#bindingId,
              error_code: "MATRIX_AUTH_EXPIRED",
            });
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) return resolve();
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return;
          }
          consecutiveFailures += 1;
          markedConnected = false;
          const backoffMs = computeJitteredBackoffMs({
            attempt: consecutiveFailures,
            baseMs: 2_000,
            maxMs: 60_000,
            random: this.#randomImpl,
          });
          await ctx.onStatus({
            runtimeStatus: "error",
            errorCode: "MATRIX_NETWORK_ERROR",
            cooldownUntil: null,
          });
          this.#logger.log("warn", "channels.matrix_sync_failed", {
            binding_id: this.#bindingId,
            error_code: "MATRIX_NETWORK_ERROR",
            failures: consecutiveFailures,
            backoff_ms: backoffMs,
          });
          await this.#sleepImpl(backoffMs, controller.signal).catch(
            () => undefined,
          );
        }
      }
    } finally {
      ctx.signal.removeEventListener("abort", abort);
      this.#offAirgap?.();
      this.#offAirgap = undefined;
      this.#runSignal = undefined;
      if (ctx.signal.aborted || isNodeAirgapBlockingOutbound())
        this.#clearRuntimeState();
    }
  }

  #clearRuntimeState(): void {
    this.#accessToken = "";
    this.#botUserId = "";
    this.#remoteUserId = undefined;
    this.#roomId = undefined;
    this.#syncSince = undefined;
    this.#directRoomIds.clear();
    this.#inFlight.clear();
    this.#completed.clear();
    this.#retryAttempts.clear();
  }

  #markEventCompleted(externalId: string): void {
    this.#retryAttempts.delete(externalId);
    this.#completed.delete(externalId);
    this.#completed.add(externalId);
    while (this.#completed.size > MATRIX_MAX_COMPLETED_EVENTS) {
      const oldest = this.#completed.values().next().value;
      if (oldest === undefined) break;
      this.#completed.delete(oldest);
    }
  }

  #transientEventResult(externalId: string, markCompleted = true): boolean {
    const attempts = (this.#retryAttempts.get(externalId) ?? 0) + 1;
    if (attempts >= 3) {
      this.#retryAttempts.delete(externalId);
      if (markCompleted) this.#markEventCompleted(externalId);
      return true;
    }
    this.#retryAttempts.delete(externalId);
    this.#retryAttempts.set(externalId, attempts);
    while (this.#retryAttempts.size > MATRIX_MAX_RETRY_ATTEMPTS) {
      const oldest = this.#retryAttempts.keys().next().value;
      if (oldest === undefined) break;
      this.#retryAttempts.delete(oldest);
    }
    return false;
  }

  async #processSync(
    response: MatrixSyncResponse,
    ctx: AdapterRunContext,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.#updateAccountData(response);
    let allAccepted = true;
    const joined = response.rooms?.join ?? {};
    for (const [roomId, room] of Object.entries(joined)) {
      if (signal.aborted) return false;
      const state = room.state?.events ?? [];
      if (
        !(
          this.#directRoomIds.has(roomId) ||
          isMatrixDirectRoom(
            roomId,
            state,
            this.#botUserId,
            response.account_data?.events,
          )
        )
      )
        continue;
      const events = room.timeline?.events ?? [];
      for (const event of events)
        if (!(await this.#processEvent({ roomId, event, state }, ctx, signal)))
          allAccepted = false;
    }
    return allAccepted;
  }

  #updateAccountData(response: MatrixSyncResponse): void {
    const direct = response.account_data?.events?.find(
      (event) => event.type === "m.direct",
    );
    if (!direct?.content || typeof direct.content !== "object") return;
    this.#directRoomIds.clear();
    for (const rooms of Object.values(direct.content))
      if (Array.isArray(rooms))
        for (const roomId of rooms)
          if (typeof roomId === "string") this.#directRoomIds.add(roomId);
  }

  async #processEvent(
    item: QueuedEvent,
    ctx: AdapterRunContext,
    signal: AbortSignal,
  ): Promise<boolean> {
    const event = item.event;
    const externalId = event.event_id?.trim() || "";
    if (
      !externalId ||
      event.type !== "m.room.message" ||
      !event.sender ||
      event.sender === this.#botUserId ||
      this.#completed.has(externalId) ||
      this.#inFlight.has(externalId)
    )
      return true;
    if (this.#remoteUserId && event.sender !== this.#remoteUserId) return true;
    this.#inFlight.add(externalId);
    try {
      const content = event.content ?? {};
      const body = typeof content.body === "string" ? content.body : "";
      const code = extractMatrixPairingCode(body);
      if (!this.#remoteUserId) {
        if (!code || !ctx.onClaimPairing) {
          this.#markEventCompleted(externalId);
          return true;
        }
        const claimed = await ctx.onClaimPairing({
          senderExternalId: event.sender,
          code,
          remoteDisplayName: event.sender,
          adapterStatePatch: { room_id: item.roomId },
        });
        if (claimed.claimed) {
          this.#remoteUserId = claimed.remoteUserId || event.sender;
          this.#roomId = item.roomId;
          if (
            ctx.verifyBindingActive &&
            (await ctx.verifyBindingActive(signal))
          ) {
            await this.sendText({
              text: formatChannelPairedGreeting("Matrix"),
              roomSeq: 0,
              signal,
              beforeAttempt: ctx.verifyBindingActive,
              beforePhysicalSend: ctx.verifyBindingActive,
              disarmPhysicalSend: async (hookSignal) =>
                ctx.verifyBindingActive &&
                (await ctx.verifyBindingActive(hookSignal))
                  ? "disarmed"
                  : "conflict",
            });
          }
        }
        this.#markEventCompleted(externalId);
        return true;
      }
      if (!body && !content.url) {
        this.#markEventCompleted(externalId);
        return true;
      }
      const reply = content["m.relates_to"];
      const hasQuoteReference = Boolean(
        reply &&
        typeof reply === "object" &&
        (reply as Record<string, unknown>)["m.in_reply_to"],
      );
      let attachments: InboundChannelAttachment[] | undefined;
      const mediaUrl =
        typeof content.url === "string" ? content.url : undefined;
      if (mediaUrl) {
        try {
          attachments = [
            {
              filename: body || "matrix-media",
              ...(typeof content.info === "object" &&
              content.info &&
              typeof (content.info as Record<string, unknown>).mimetype ===
                "string"
                ? {
                    mediaType: (content.info as Record<string, unknown>)
                      .mimetype as string,
                  }
                : {}),
              bytes: await matrixDownloadMedia({
                homeserverUrl: this.#homeserverUrl,
                accessToken: this.#accessToken,
                allowPrivateNetwork: this.#allowPrivateNetwork,
                contentUri: mediaUrl,
                abortSignal: signal,
                fetchImpl: this.#fetchImpl,
                ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
              }),
            },
          ];
        } catch (error) {
          if (
            !(error instanceof MatrixPermanentError) &&
            !(error instanceof SelfHostedUrlError) &&
            (!(error instanceof MatrixApiError) || error.retryable)
          ) {
            if (!this.#transientEventResult(externalId, false)) return false;
          }
          // The bounded retry budget is exhausted. Deliver the text with its
          // media marker so a caption can never become an approval reply.
          attachments = undefined;
        }
      }
      const message: InboundChannelMessage = {
        externalId,
        senderExternalId: event.sender,
        text: body,
        receivedAtMs: event.origin_server_ts || this.#nowMs(),
        ...(hasQuoteReference ? { hasQuoteReference: true } : {}),
        ...(content.msgtype !== "m.text"
          ? { hasMedia: true, allowTextDecisionReply: false }
          : {}),
        ...(attachments ? { attachments } : {}),
      };
      const accepted = await ctx.onInbound(message);
      if (!accepted) {
        if (this.#transientEventResult(externalId, true)) {
          this.#logger.log("warn", "channels.matrix_inbound_dropped", {
            binding_id: this.#bindingId,
            reason: "inbound_rejected",
          });
          return true;
        }
        return false;
      }
      this.#roomId = item.roomId;
      this.#markEventCompleted(externalId);
      return true;
    } catch (error) {
      // Thrown onInbound errors represent transient TeamHub/upload failures
      // where the adapter MUST hold its sync cursor and retry with backoff
      // rather than silently dropping the event after a fixed attempt cap.
      this.#logger.log("warn", "channels.matrix_inbound_failed", {
        binding_id: this.#bindingId,
        error_code:
          error instanceof MatrixApiError
            ? `HTTP_${String(error.httpStatus)}`
            : "MATRIX_INBOUND_ERROR",
      });
      return false;
    } finally {
      this.#inFlight.delete(externalId);
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    return this.#sendMarkdown(message.text, message);
  }
  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    return this.#sendMarkdown(card.text, card);
  }

  async #sendMarkdown(
    text: string,
    message: OutboundChannelMessage | OutboundChannelCard,
  ): Promise<SendOutcome> {
    const preflight = this.canSend();
    if (!preflight.ok) return { ...preflight, retryable: false };
    const signal = message.signal ?? this.#runSignal;
    try {
      let sentMessageId: string | undefined;
      for (const chunk of splitMatrixMarkdown(text, MATRIX_MAX_TEXT_CHARS)) {
        const result = await matrixSendEvent({
          homeserverUrl: this.#homeserverUrl,
          accessToken: this.#accessToken,
          allowPrivateNetwork: this.#allowPrivateNetwork,
          roomId: this.#roomId!,
          txnId: `${this.#bindingId}-${message.roomSeq}-${this.#nowMs()}`,
          content: {
            msgtype: "m.text",
            body: chunk,
            format: "org.matrix.custom.html",
            formatted_body: safeMatrixFormattedBody(chunk),
          },
          abortSignal: signal,
          fetchImpl: this.#fetchImpl,
          ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
          ...(message.beforeAttempt
            ? { beforeAttempt: message.beforeAttempt }
            : {}),
          ...(message.beforePhysicalSend
            ? { beforePhysicalSend: message.beforePhysicalSend }
            : {}),
          ...(message.disarmPhysicalSend
            ? { disarmPhysicalSend: message.disarmPhysicalSend }
            : {}),
        });
        sentMessageId = result.event_id;
      }
      return {
        ok: true,
        ...(sentMessageId
          ? { sentMessageId, externalMessageId: sentMessageId }
          : {}),
      };
    } catch (error) {
      return this.#mapError(error);
    }
  }

  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const preflight = this.canSend();
    if (!preflight.ok) return { ...preflight, retryable: false };
    const signal = media.signal ?? this.#runSignal;
    try {
      const upload = await matrixUploadMedia({
        homeserverUrl: this.#homeserverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        bytes: media.bytes,
        mediaType: media.mediaType,
        filename: media.filename,
        abortSignal: signal,
        fetchImpl: this.#fetchImpl,
        ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
        ...(media.disarmPhysicalSend
          ? { disarmPhysicalSend: media.disarmPhysicalSend }
          : {}),
      });
      if (!upload.content_uri)
        throw new MatrixApiError({
          path: "/upload",
          httpStatus: 200,
          message: "missing content URI",
          ambiguousDelivery: true,
        });
      const sent = await matrixSendEvent({
        homeserverUrl: this.#homeserverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        roomId: this.#roomId!,
        txnId: `${this.#bindingId}-${media.roomSeq}-${this.#nowMs()}`,
        content: {
          msgtype: "m.file",
          body: media.filename,
          url: upload.content_uri,
          info: { mimetype: media.mediaType, size: media.bytes.byteLength },
        },
        abortSignal: signal,
        fetchImpl: this.#fetchImpl,
        ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
        ...(media.disarmPhysicalSend
          ? { disarmPhysicalSend: media.disarmPhysicalSend }
          : {}),
      });
      return {
        ok: true,
        ...(sent.event_id
          ? { sentMessageId: sent.event_id, externalMessageId: sent.event_id }
          : {}),
      };
    } catch (error) {
      return this.#mapError(error);
    }
  }

  #mapError(error: unknown): SendOutcome {
    if (error instanceof MatrixPreSendBlockedError)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    if (error instanceof AirgapBlockedError)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    if (error instanceof SelfHostedUrlError)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: error.errorCode,
      };
    if (error instanceof MatrixApiError) {
      const permanentRejection =
        !error.retryable &&
        !error.ambiguousDelivery &&
        !error.intentCasConflict &&
        error.confirmedNotSent &&
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        error.httpStatus !== 401 &&
        error.httpStatus !== 403 &&
        error.httpStatus !== 408 &&
        error.httpStatus !== 409 &&
        error.httpStatus !== 429;
      const rateLimited =
        !error.ambiguousDelivery &&
        !error.intentCasConflict &&
        error.httpStatus === 429;
      return {
        ok: false,
        retryable: error.retryable,
        confirmedNotSent: error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        ...(permanentRejection ? { permanentRejection: true } : {}),
        ...(error.intentCasConflict ? { intentCasConflict: true } : {}),
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : error.intentCasConflict
            ? "CHANNEL_INTENT_CAS_CONFLICT"
            : rateLimited
              ? "MATRIX_RATE_LIMITED"
              : `MATRIX_HTTP_${String(error.httpStatus)}`,
      };
    }
    if (error instanceof MatrixPermanentError)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: error.errorCode,
      };
    return {
      ok: false,
      retryable: true,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    };
  }
}
