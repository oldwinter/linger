import { sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import {
  formatChannelPairedGreeting,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../../../airgap-runtime.js";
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
  extractMattermostPairingCode,
  MATTERMOST_CAPABILITIES,
  MATTERMOST_MAX_TEXT_CHARS,
  MattermostApiError,
  MattermostPermanentError,
  MattermostPreSendBlockedError,
  splitMattermostMarkdown,
  type MattermostPost,
  type MattermostWebSocketEvent,
} from "./protocol.js";
import {
  mattermostCreatePost,
  mattermostDownloadFile,
  mattermostGetDirectChannel,
  mattermostGetChannel,
  mattermostUploadFile,
  mattermostWhoAmI,
} from "./rest.js";
import {
  MattermostWebSocketClient,
  type MattermostWebSocketFactory,
} from "./ws-client.js";

const MATTERMOST_WS_HEALTHY_DWELL_MS = 5_000;
const MATTERMOST_MAX_COMPLETED_ENTRIES = 2_000;
export const MATTERMOST_MAX_RETRY_ATTEMPTS_ENTRIES = 2_000;
export const MATTERMOST_RETRY_ATTEMPTS_TTL_MS = 15 * 60_000;

interface RetryAttemptEntry {
  readonly count: number;
  readonly updatedAtMs: number;
}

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
  readonly lookupImpl?: SelfHostedLookup;
  readonly webSocketFactory?: MattermostWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly nowMs?: () => number;
  readonly healthyDwellMs?: number;
}

export class MattermostAdapter implements ChannelAdapter {
  readonly provider = "mattermost" as const;
  readonly capabilities = MATTERMOST_CAPABILITIES;
  readonly #bindingId: string;
  readonly #serverUrl: string;
  #accessToken: string;
  readonly #allowPrivateNetwork: boolean;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch | undefined;
  readonly #lookupImpl: SelfHostedLookup | undefined;
  readonly #webSocketFactory: MattermostWebSocketFactory | undefined;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  readonly #healthyDwellMs: number;
  #botId: string | undefined;
  #remoteUserId: string | undefined;
  #channelId: string | undefined;
  #runSignal: AbortSignal | undefined;
  #ws: MattermostWebSocketClient | undefined;
  readonly #inFlight = new Set<string>();
  readonly #completed = new Set<string>();
  readonly #retryAttempts = new Map<string, RetryAttemptEntry>();
  readonly #verifiedDirectChannels = new Set<string>();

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
    this.#fetchImpl = options.fetchImpl;
    this.#lookupImpl = options.lookupImpl;
    this.#webSocketFactory = options.webSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#healthyDwellMs = Math.max(
      0,
      options.healthyDwellMs ?? MATTERMOST_WS_HEALTHY_DWELL_MS,
    );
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

  async #verifyWhoAmI(signal: AbortSignal): Promise<string> {
    try {
      const me = await mattermostWhoAmI({
        serverUrl: this.#serverUrl,
        accessToken: this.#accessToken,
        allowPrivateNetwork: this.#allowPrivateNetwork,
        abortSignal: signal,
        fetchImpl: this.#fetchImpl,
        ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
      });
      this.#botId = me.id;
      return me.id;
    } catch (error) {
      if (
        error instanceof MattermostPermanentError &&
        error.errorCode === "MATTERMOST_FORBIDDEN"
      ) {
        throw new MattermostPermanentError(
          "MATTERMOST_AUTH_EXPIRED",
          error.message,
        );
      }
      throw error;
    }
  }

  async start(ctx: AdapterRunContext): Promise<void> {
    this.#runSignal = ctx.signal;
    let consecutiveFailures = 0;
    try {
      while (!ctx.signal.aborted && !isNodeAirgapBlockingOutbound()) {
        let authenticatedAtMs: number | undefined;
        const isHealthySession = (): boolean =>
          authenticatedAtMs !== undefined &&
          this.#nowMs() - authenticatedAtMs >= this.#healthyDwellMs;
        try {
          const botId = await this.#verifyWhoAmI(ctx.signal);
          if (this.#remoteUserId && !this.#verifiedDirectChannels.size) {
            const channel = await mattermostGetDirectChannel({
              serverUrl: this.#serverUrl,
              accessToken: this.#accessToken,
              allowPrivateNetwork: this.#allowPrivateNetwork,
              botId,
              ownerId: this.#remoteUserId,
              abortSignal: ctx.signal,
              fetchImpl: this.#fetchImpl,
              ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            });
            this.#channelId = channel.id;
            if (channel.type !== "D")
              throw new MattermostPermanentError(
                "MATTERMOST_NOT_DIRECT_CHANNEL",
                "Mattermost channel is not direct.",
              );
            this.#verifiedDirectChannels.add(channel.id);
          }
          this.#ws = new MattermostWebSocketClient({
            serverUrl: this.#serverUrl,
            accessToken: this.#accessToken,
            allowPrivateNetwork: this.#allowPrivateNetwork,
            signal: ctx.signal,
            ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            ...(this.#webSocketFactory
              ? { factory: this.#webSocketFactory }
              : {}),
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
          authenticatedAtMs = this.#nowMs();
          await ctx.onStatus({
            runtimeStatus: "connected",
            errorCode: null,
            cooldownUntil: null,
          });
          await this.#ws.waitUntilClosed();
          this.#ws.close();
          this.#ws = undefined;
          if (ctx.signal.aborted || isNodeAirgapBlockingOutbound()) return;
          // Probe token validity BEFORE reporting a network error or sleeping
          // so mid-run revocation transitions directly to auth_expired.
          await this.#verifyWhoAmI(ctx.signal);
          consecutiveFailures = isHealthySession()
            ? 1
            : consecutiveFailures + 1;
          const reconnectMs = computeJitteredBackoffMs({
            attempt: consecutiveFailures,
            baseMs: 2_000,
            maxMs: 60_000,
            random: this.#randomImpl,
          });
          await ctx.onStatus({
            runtimeStatus: "error",
            errorCode: "MATTERMOST_NETWORK_ERROR",
            cooldownUntil: null,
          });
          await this.#sleepImpl(reconnectMs, ctx.signal).catch(() => undefined);
        } catch (error) {
          this.#ws?.close();
          this.#ws = undefined;
          if (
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
          if (error instanceof MattermostPermanentError) {
            this.#clearRuntimeState();
            await ctx.onStatus({
              runtimeStatus:
                error.errorCode === "MATTERMOST_AUTH_EXPIRED"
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
          const auth =
            error instanceof MattermostApiError &&
            (error.httpStatus === 401 || error.httpStatus === 403);
          if (auth) {
            this.#clearRuntimeState();
            await ctx.onStatus({
              runtimeStatus: "auth_expired",
              errorCode: "MATTERMOST_AUTH_EXPIRED",
              cooldownUntil: null,
            });
            this.#logger.log("warn", "channels.mattermost_start_failed", {
              binding_id: this.#bindingId,
              error_code: "MATTERMOST_AUTH_EXPIRED",
            });
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) return resolve();
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return;
          }
          consecutiveFailures = isHealthySession()
            ? 1
            : consecutiveFailures + 1;
          const backoffMs = computeJitteredBackoffMs({
            attempt: consecutiveFailures,
            baseMs: 2_000,
            maxMs: 60_000,
            random: this.#randomImpl,
          });
          await ctx.onStatus({
            runtimeStatus: "error",
            errorCode: "MATTERMOST_NETWORK_ERROR",
            cooldownUntil: null,
          });
          this.#logger.log("warn", "channels.mattermost_start_failed", {
            binding_id: this.#bindingId,
            error_code: "MATTERMOST_NETWORK_ERROR",
            failures: consecutiveFailures,
            backoff_ms: backoffMs,
          });
          await this.#sleepImpl(backoffMs, ctx.signal).catch(() => undefined);
        }
      }
    } finally {
      this.#ws?.close();
      this.#ws = undefined;
      this.#runSignal = undefined;
      this.#retryAttempts.clear();
      if (ctx.signal.aborted || isNodeAirgapBlockingOutbound())
        this.#clearRuntimeState();
    }
  }

  #clearRuntimeState(): void {
    this.#accessToken = "";
    this.#botId = undefined;
    this.#remoteUserId = undefined;
    this.#channelId = undefined;
    this.#verifiedDirectChannels.clear();
    this.#inFlight.clear();
    this.#completed.clear();
    this.#retryAttempts.clear();
  }

  #markCompleted(externalId: string): void {
    this.#completed.delete(externalId);
    this.#completed.add(externalId);
    while (this.#completed.size > MATTERMOST_MAX_COMPLETED_ENTRIES) {
      const oldest = this.#completed.values().next().value;
      if (oldest === undefined) break;
      this.#completed.delete(oldest);
    }
  }

  #evictExpiredRetryAttempts(nowMs: number): void {
    // Entries are re-inserted on every update, so Map iteration order matches
    // insertion recency and stops at the first non-expired entry.
    for (const [id, entry] of this.#retryAttempts) {
      if (nowMs - entry.updatedAtMs < MATTERMOST_RETRY_ATTEMPTS_TTL_MS) {
        break;
      }
      this.#retryAttempts.delete(id);
    }
  }

  #transientEventResult(externalId: string, markCompleted = true): boolean {
    const now = this.#nowMs();
    this.#evictExpiredRetryAttempts(now);
    const existing = this.#retryAttempts.get(externalId);
    const priorCount =
      existing && now - existing.updatedAtMs < MATTERMOST_RETRY_ATTEMPTS_TTL_MS
        ? existing.count
        : 0;
    const attempts = priorCount + 1;
    this.#retryAttempts.delete(externalId);
    if (attempts >= 3) {
      if (markCompleted) this.#markCompleted(externalId);
      return true;
    }
    while (this.#retryAttempts.size >= MATTERMOST_MAX_RETRY_ATTEMPTS_ENTRIES) {
      const oldest = this.#retryAttempts.keys().next().value;
      if (oldest === undefined) break;
      this.#retryAttempts.delete(oldest);
    }
    this.#retryAttempts.set(externalId, {
      count: attempts,
      updatedAtMs: now,
    });
    return false;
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
    const channelType = frame.data.channel_type;
    if (
      !post ||
      post.user_id === this.#botId ||
      !post.id ||
      this.#completed.has(`${post.id}:${frame.seq ?? 0}`) ||
      this.#inFlight.has(`${post.id}:${frame.seq ?? 0}`)
    )
      return;
    const externalId = `${post.id}:${frame.seq ?? 0}`;
    if (
      typeof channelType === "string" &&
      channelType.length > 0 &&
      channelType !== "D"
    )
      return;
    if (!this.#verifiedDirectChannels.has(post.channel_id)) {
      try {
        const channel = await mattermostGetChannel({
          serverUrl: this.#serverUrl,
          accessToken: this.#accessToken,
          allowPrivateNetwork: this.#allowPrivateNetwork,
          channelId: post.channel_id,
          abortSignal: ctx.signal,
          fetchImpl: this.#fetchImpl,
          ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
        });
        if (channel.type !== "D") return;
        this.#verifiedDirectChannels.add(post.channel_id);
      } catch {
        return;
      }
    }
    if (this.#channelId && post.channel_id !== this.#channelId) return;
    if (this.#remoteUserId && post.user_id !== this.#remoteUserId) return;
    this.#inFlight.add(externalId);
    let retryExhausted = false;
    try {
      const text = post.message || "";
      const code = extractMattermostPairingCode(text);
      if (!this.#remoteUserId) {
        if (!code || !ctx.onClaimPairing) {
          this.#markCompleted(externalId);
          return;
        }
        const claimed = await ctx.onClaimPairing({
          senderExternalId: post.user_id,
          code,
          remoteDisplayName: post.user_id,
          adapterStatePatch: { channel_id: post.channel_id },
        });
        if (claimed.claimed) {
          this.#remoteUserId = claimed.remoteUserId || post.user_id;
          this.#channelId = post.channel_id;
          if (
            ctx.verifyBindingActive &&
            (await ctx.verifyBindingActive(ctx.signal))
          )
            await this.sendText({
              text: formatChannelPairedGreeting("Mattermost"),
              roomSeq: 0,
              signal: ctx.signal,
              beforeAttempt: ctx.verifyBindingActive,
              beforePhysicalSend: ctx.verifyBindingActive,
              disarmPhysicalSend: async (hookSignal) =>
                ctx.verifyBindingActive &&
                (await ctx.verifyBindingActive(hookSignal))
                  ? "disarmed"
                  : "conflict",
            });
        }
        this.#markCompleted(externalId);
        return;
      }
      if (!text && !post.file_ids?.length) {
        this.#markCompleted(externalId);
        return;
      }
      let attachments: InboundChannelAttachment[] | undefined;
      if (post.file_ids?.length) {
        attachments = [];
        for (const fileId of post.file_ids) {
          try {
            const downloaded = await mattermostDownloadFile({
              serverUrl: this.#serverUrl,
              accessToken: this.#accessToken,
              allowPrivateNetwork: this.#allowPrivateNetwork,
              fileId,
              abortSignal: ctx.signal,
              fetchImpl: this.#fetchImpl,
              ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
            });
            attachments.push({ filename: fileId, bytes: downloaded.bytes });
          } catch (error) {
            if (
              !(error instanceof MattermostPermanentError) &&
              (!(error instanceof MattermostApiError) || error.retryable)
            ) {
              if (!retryExhausted) {
                if (!this.#transientEventResult(externalId, false)) return;
                retryExhausted = true;
              }
            }
            // Preserve the media marker and body without allowing a caption to
            // become an approval response when the download is unavailable.
          }
        }
      }
      const message: InboundChannelMessage = {
        externalId,
        senderExternalId: post.user_id,
        text,
        receivedAtMs: post.create_at || Date.now(),
        ...(post.file_ids?.length
          ? { hasMedia: true, allowTextDecisionReply: false }
          : {}),
        ...(post.root_id
          ? { hasQuoteReference: true, replyToExternalId: post.root_id }
          : {}),
        ...(attachments?.length ? { attachments } : {}),
      };
      if (!(await ctx.onInbound(message))) {
        if (retryExhausted) {
          this.#retryAttempts.delete(externalId);
          this.#markCompleted(externalId);
        } else {
          this.#transientEventResult(externalId, true);
        }
        return;
      }
      this.#retryAttempts.delete(externalId);
      this.#markCompleted(externalId);
    } catch {
      if (retryExhausted) {
        this.#retryAttempts.delete(externalId);
        this.#markCompleted(externalId);
      } else {
        this.#transientEventResult(externalId, true);
      }
      this.#logger.log("warn", "channels.mattermost_inbound_failed", {
        binding_id: this.#bindingId,
        error_code: "MATTERMOST_INBOUND_ERROR",
      });
    } finally {
      this.#inFlight.delete(externalId);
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
        ...(this.#lookupImpl ? { lookupImpl: this.#lookupImpl } : {}),
        ...(media.beforeAttempt ? { beforeAttempt: media.beforeAttempt } : {}),
        ...(media.beforePhysicalSend
          ? { beforePhysicalSend: media.beforePhysicalSend }
          : {}),
        ...(media.disarmPhysicalSend
          ? { disarmPhysicalSend: media.disarmPhysicalSend }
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
    if (error instanceof SelfHostedUrlError)
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: error.errorCode,
      };
    if (error instanceof MattermostApiError) {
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
              ? "MATTERMOST_RATE_LIMITED"
              : `MATTERMOST_HTTP_${String(error.httpStatus)}`,
      };
    }
    if (error instanceof MattermostPermanentError)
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
