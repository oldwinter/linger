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
  InboundChannelMessage,
  OutboundChannelCard,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../../adapter.js";
import { assertSafeSelfHostedUrl } from "../selfhosted-url.js";
import {
  extractMattermostPairingCode,
  MATTERMOST_CAPABILITIES,
  MATTERMOST_MAX_TEXT_CHARS,
  MattermostApiError,
  MattermostPreSendBlockedError,
  splitMattermostMarkdown,
  type MattermostPost,
  type MattermostWebSocketEvent,
} from "./protocol.js";
import {
  mattermostCreatePost,
  mattermostGetDirectChannel,
  mattermostUploadFile,
  mattermostWhoAmI,
} from "./rest.js";
import {
  MattermostWebSocketClient,
  type MattermostWebSocketFactory,
} from "./ws-client.js";

export interface MattermostAdapterOptions {
  readonly bindingId: string;
  readonly serverUrl: string;
  readonly accessToken: string;
  readonly allowPrivateNetwork?: boolean;
  readonly botId?: string;
  readonly remoteUserId?: string;
  readonly initialState?: Record<string, unknown>;
  readonly initialPendingCard?: PendingCardState;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: MattermostWebSocketFactory;
}

export class MattermostAdapter implements ChannelAdapter {
  readonly provider = "mattermost" as const;
  readonly capabilities = MATTERMOST_CAPABILITIES;
  readonly #bindingId: string;
  readonly #serverUrl: string;
  readonly #accessToken: string;
  readonly #allowPrivateNetwork: boolean;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #webSocketFactory: MattermostWebSocketFactory | undefined;
  #botId: string | undefined;
  #remoteUserId: string | undefined;
  #channelId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #ws: MattermostWebSocketClient | undefined;
  readonly #inFlight = new Set<string>();
  readonly #completed = new Set<string>();

  constructor(options: MattermostAdapterOptions) {
    this.#bindingId = options.bindingId;
    this.#serverUrl = assertSafeSelfHostedUrl(
      options.serverUrl,
      options.allowPrivateNetwork,
    );
    this.#accessToken = options.accessToken.trim();
    this.#allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.#botId = options.botId?.trim() || undefined;
    this.#remoteUserId = options.remoteUserId?.trim() || undefined;
    this.#channelId =
      typeof options.initialState?.channel_id === "string"
        ? options.initialState.channel_id
        : undefined;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#webSocketFactory = options.webSocketFactory;
  }
  canSend(): SendPreflight {
    return isNodeAirgapBlockingOutbound()
      ? { ok: false, errorCode: "AIRGAP_BLOCKED" }
      : this.#remoteUserId && this.#channelId
        ? { ok: true }
        : { ok: false, errorCode: "MATTERMOST_NOT_PAIRED" };
  }
  getConnectionGeneration(): number {
    return 0;
  }
  getRateLimitGeneration(): number {
    return 0;
  }
  splitText(text: string): readonly string[] {
    return splitMattermostMarkdown(text, MATTERMOST_MAX_TEXT_CHARS);
  }
  splitPlainText(text: string): readonly string[] {
    return splitMattermostMarkdown(text, MATTERMOST_MAX_TEXT_CHARS);
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    this.#runSignal = ctx.signal;
    try {
      const me = await mattermostWhoAmI({
        serverUrl: this.#serverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        abortSignal: ctx.signal,
        fetchImpl: this.#fetchImpl,
      });
      this.#botId = me.id;
      if (this.#remoteUserId) {
        const channel = await mattermostGetDirectChannel({
          serverUrl: this.#serverUrl,
          accessToken: this.#accessToken,
          allowPrivateNetwork: this.#allowPrivateNetwork,
          botId: this.#botId,
          ownerId: this.#remoteUserId,
          abortSignal: ctx.signal,
          fetchImpl: this.#fetchImpl,
        });
        this.#channelId = channel.id;
      }
      await ctx.onStatus({
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
      });
      this.#ws = new MattermostWebSocketClient({
        serverUrl: this.#serverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        signal: ctx.signal,
        ...(this.#webSocketFactory ? { factory: this.#webSocketFactory } : {}),
        onEvent: (event) => {
          void this.#handleEvent(event, ctx);
        },
        onFatalError: (errorCode) => {
          void ctx.onStatus({
            runtimeStatus: "error",
            errorCode,
            cooldownUntil: null,
          });
        },
      });
      await this.#ws.connect();
    } catch (error) {
      if (
        ctx.signal.aborted ||
        isNodeAirgapBlockingOutbound() ||
        error instanceof AirgapBlockedError
      )
        return;
      const auth =
        error instanceof MattermostApiError &&
        (error.httpStatus === 401 || error.httpStatus === 403);
      await ctx.onStatus({
        runtimeStatus: auth ? "auth_expired" : "error",
        errorCode: auth
          ? "MATTERMOST_AUTH_EXPIRED"
          : "MATTERMOST_NETWORK_ERROR",
        cooldownUntil: null,
      });
      this.#logger.log("warn", "channels.mattermost_start_failed", {
        binding_id: this.#bindingId,
        error_code: auth
          ? "MATTERMOST_AUTH_EXPIRED"
          : "MATTERMOST_NETWORK_ERROR",
      });
    } finally {
      this.#ws?.close();
      this.#ws = undefined;
    }
  }

  async #handleEvent(
    frame: MattermostWebSocketEvent,
    ctx: AdapterRunContext,
  ): Promise<void> {
    if (frame.event !== "posted" || !frame.data) return;
    const raw = frame.data.post;
    let post: MattermostPost | undefined;
    if (typeof raw === "string") {
      try {
        post = JSON.parse(raw) as MattermostPost;
      } catch {
        return;
      }
    } else if (raw && typeof raw === "object") post = raw as MattermostPost;
    if (
      !post ||
      post.user_id === this.#botId ||
      post.channel_id !== this.#channelId ||
      !post.id ||
      this.#completed.has(post.id) ||
      this.#inFlight.has(post.id)
    )
      return;
    if (this.#remoteUserId && post.user_id !== this.#remoteUserId) return;
    this.#inFlight.add(post.id);
    try {
      const text = post.message || "";
      const code = extractMattermostPairingCode(text);
      if (!this.#remoteUserId && code && ctx.onClaimPairing) {
        const claimed = await ctx.onClaimPairing({
          senderExternalId: post.user_id,
          code,
          remoteDisplayName: post.user_id,
          adapterStatePatch: { channel_id: post.channel_id },
        });
        if (claimed.claimed) {
          this.#remoteUserId = claimed.remoteUserId || post.user_id;
          this.#channelId = post.channel_id;
          await this.sendText({
            text: formatChannelPairedGreeting("Mattermost"),
            roomSeq: 0,
            signal: ctx.signal,
          });
        }
      }
      if (!text && !post.file_ids?.length) return;
      const message: InboundChannelMessage = {
        externalId: `${post.id}:${frame.seq ?? 0}`,
        senderExternalId: post.user_id,
        text,
        receivedAtMs: post.create_at || Date.now(),
        ...(post.file_ids?.length
          ? { hasMedia: true, allowTextDecisionReply: false }
          : {}),
        ...(post.root_id
          ? { hasQuoteReference: true, replyToExternalId: post.root_id }
          : {}),
      };
      await ctx.onInbound(message);
      this.#completed.add(post.id);
      while (this.#completed.size > 2_000)
        this.#completed.delete(this.#completed.values().next().value!);
    } catch {
      this.#logger.log("warn", "channels.mattermost_inbound_failed", {
        binding_id: this.#bindingId,
        error_code: "MATTERMOST_INBOUND_ERROR",
      });
    } finally {
      this.#inFlight.delete(post.id);
    }
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    return this.#send(message.text, message);
  }
  async sendCard(card: OutboundChannelCard): Promise<SendOutcome> {
    return this.#send(card.text, card);
  }
  async #send(
    text: string,
    message: OutboundChannelMessage | OutboundChannelCard,
  ): Promise<SendOutcome> {
    const preflight = this.canSend();
    if (!preflight.ok) return { ...preflight, retryable: false };
    try {
      let sent: MattermostPost | undefined;
      for (const chunk of splitMattermostMarkdown(
        text,
        MATTERMOST_MAX_TEXT_CHARS,
      ))
        sent = await mattermostCreatePost({
          serverUrl: this.#serverUrl,
          accessToken: this.#accessToken,
          allowPrivateNetwork: this.#allowPrivateNetwork,
          channelId: this.#channelId!,
          message: chunk,
          abortSignal: message.signal ?? this.#runSignal,
          fetchImpl: this.#fetchImpl,
          ...(message.beforeAttempt
            ? { beforeAttempt: message.beforeAttempt }
            : {}),
          ...(message.beforePhysicalSend
            ? { beforePhysicalSend: message.beforePhysicalSend }
            : {}),
        });
      return {
        ok: true,
        ...(sent?.id
          ? { sentMessageId: sent.id, externalMessageId: sent.id }
          : {}),
      };
    } catch (error) {
      return this.#mapError(error);
    }
  }
  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    const preflight = this.canSend();
    if (!preflight.ok) return { ...preflight, retryable: false };
    try {
      const upload = await mattermostUploadFile({
        serverUrl: this.#serverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        channelId: this.#channelId!,
        bytes: media.bytes,
        filename: media.filename,
        mediaType: media.mediaType,
        abortSignal: media.signal ?? this.#runSignal,
        fetchImpl: this.#fetchImpl,
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
      });
      const ids =
        upload.file_infos
          ?.map((file) => file.id)
          .filter((id): id is string => Boolean(id)) ?? [];
      const post = await mattermostCreatePost({
        serverUrl: this.#serverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        channelId: this.#channelId!,
        message: media.filename,
        abortSignal: media.signal ?? this.#runSignal,
        fetchImpl: this.#fetchImpl,
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
      });
      return {
        ok: true,
        ...(post.id
          ? { sentMessageId: post.id, externalMessageId: post.id }
          : {}),
        ...(ids.length
          ? { adapterStatePatch: { last_file_id: ids[ids.length - 1] } }
          : {}),
      };
    } catch (error) {
      return this.#mapError(error);
    }
  }
  #mapError(error: unknown): SendOutcome {
    if (
      error instanceof MattermostPreSendBlockedError ||
      error instanceof AirgapBlockedError
    )
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    if (error instanceof MattermostApiError)
      return {
        ok: false,
        retryable: error.retryable,
        confirmedNotSent: error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : `MATTERMOST_HTTP_${String(error.httpStatus)}`,
      };
    return {
      ok: false,
      retryable: true,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    };
  }
}
