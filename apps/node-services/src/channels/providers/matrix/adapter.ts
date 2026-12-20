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
import { assertSafeSelfHostedUrl } from "../selfhosted-url.js";
import {
  extractMatrixPairingCode,
  isMatrixDirectRoom,
  MATRIX_CAPABILITIES,
  MATRIX_MAX_TEXT_CHARS,
  MatrixApiError,
  MatrixPreSendBlockedError,
  safeMatrixFormattedBody,
  splitMatrixMarkdown,
  type MatrixRoomEvent,
  type MatrixSyncResponse,
} from "./protocol.js";
import {
  matrixSendEvent,
  matrixSync,
  matrixUploadMedia,
  matrixWhoAmI,
} from "./rest.js";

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
  readonly #accessToken: string;
  readonly #allowPrivateNetwork: boolean;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #nowMs: () => number;
  #botUserId = "";
  #remoteUserId: string | undefined;
  #roomId: string | undefined;
  #syncSince: string | undefined;
  #runSignal: AbortSignal | undefined;
  #offAirgap: (() => void) | undefined;
  readonly #inFlight = new Set<string>();
  readonly #completed = new Set<string>();

  constructor(options: MatrixAdapterOptions) {
    this.#bindingId = options.bindingId;
    this.#homeserverUrl = assertSafeSelfHostedUrl(
      options.homeserverUrl,
      options.allowPrivateNetwork,
    );
    this.#accessToken = options.accessToken.trim();
    this.#allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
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
    try {
      const me = await matrixWhoAmI({
        homeserverUrl: this.#homeserverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        abortSignal: controller.signal,
        fetchImpl: this.#fetchImpl,
      });
      this.#botUserId = me.user_id;
      if (!this.#syncSince) {
        const first = await matrixSync({
          homeserverUrl: this.#homeserverUrl,
          accessToken: this.#accessToken,
          allowPrivateNetwork: this.#allowPrivateNetwork,
          timeoutMs: 0,
          abortSignal: controller.signal,
          fetchImpl: this.#fetchImpl,
        });
        this.#syncSince = first.next_batch;
        if (this.#syncSince)
          await ctx.onStatus({
            runtimeStatus: "connected",
            errorCode: null,
            cooldownUntil: null,
            adapterStatePatch: { sync_since: this.#syncSince },
          });
      }
      await ctx.onStatus({
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
      });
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
        });
        await this.#processSync(response, ctx, controller.signal);
        if (response.next_batch) {
          this.#syncSince = response.next_batch;
          await ctx.onStatus({
            runtimeStatus: "connected",
            errorCode: null,
            cooldownUntil: null,
            adapterStatePatch: { sync_since: this.#syncSince },
          });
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
      const status =
        error instanceof MatrixApiError &&
        (error.httpStatus === 401 || error.httpStatus === 403)
          ? "auth_expired"
          : "error";
      await ctx.onStatus({
        runtimeStatus: status,
        errorCode:
          status === "auth_expired"
            ? "MATRIX_AUTH_EXPIRED"
            : "MATRIX_NETWORK_ERROR",
        cooldownUntil: null,
      });
      this.#logger.log("warn", "channels.matrix_sync_failed", {
        binding_id: this.#bindingId,
        error_code:
          status === "auth_expired"
            ? "MATRIX_AUTH_EXPIRED"
            : "MATRIX_NETWORK_ERROR",
      });
    } finally {
      this.#offAirgap?.();
      this.#offAirgap = undefined;
      this.#runSignal = undefined;
    }
  }

  async #processSync(
    response: MatrixSyncResponse,
    ctx: AdapterRunContext,
    signal: AbortSignal,
  ): Promise<void> {
    const joined = response.rooms?.join ?? {};
    for (const [roomId, room] of Object.entries(joined)) {
      if (signal.aborted) return;
      const state = room.state?.events ?? [];
      if (!isMatrixDirectRoom(roomId, state, this.#botUserId)) continue;
      const events = room.timeline?.events ?? [];
      for (const event of events)
        await this.#processEvent({ roomId, event, state }, ctx, signal);
    }
  }

  async #processEvent(
    item: QueuedEvent,
    ctx: AdapterRunContext,
    signal: AbortSignal,
  ): Promise<void> {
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
      return;
    if (this.#remoteUserId && event.sender !== this.#remoteUserId) return;
    this.#inFlight.add(externalId);
    try {
      const content = event.content ?? {};
      const body = typeof content.body === "string" ? content.body : "";
      const code = extractMatrixPairingCode(body);
      if (!this.#remoteUserId && code && ctx.onClaimPairing) {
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
            });
          }
        }
      }
      if (!body && !content.url) return;
      const reply = content["m.relates_to"];
      const hasQuoteReference = Boolean(
        reply &&
        typeof reply === "object" &&
        (reply as Record<string, unknown>)["m.in_reply_to"],
      );
      const message: InboundChannelMessage = {
        externalId,
        senderExternalId: event.sender,
        text: body,
        receivedAtMs: event.origin_server_ts || this.#nowMs(),
        ...(hasQuoteReference ? { hasQuoteReference: true } : {}),
        ...(content.msgtype !== "m.text"
          ? { hasMedia: true, allowTextDecisionReply: false }
          : {}),
      };
      await ctx.onInbound(message);
      this.#roomId = item.roomId;
      this.#completed.add(externalId);
      while (this.#completed.size > 2_000)
        this.#completed.delete(this.#completed.values().next().value!);
    } catch (error) {
      this.#logger.log("warn", "channels.matrix_inbound_failed", {
        binding_id: this.#bindingId,
        error_code:
          error instanceof MatrixApiError
            ? `HTTP_${String(error.httpStatus)}`
            : "MATRIX_INBOUND_ERROR",
      });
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
          ...(message.beforeAttempt
            ? { beforeAttempt: message.beforeAttempt }
            : {}),
          ...(message.beforePhysicalSend
            ? { beforePhysicalSend: message.beforePhysicalSend }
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
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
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
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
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
    if (error instanceof MatrixApiError)
      return {
        ok: false,
        retryable: error.retryable,
        confirmedNotSent: error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : `MATRIX_HTTP_${String(error.httpStatus)}`,
      };
    return {
      ok: false,
      retryable: true,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    };
  }
}
