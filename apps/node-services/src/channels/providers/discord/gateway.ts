import { isRecord, sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import {
  assertSafeDiscordGatewayUrl,
  classifyDiscordFatalClose,
  computeDiscordBackoffMs,
  DISCORD_GATEWAY_HOST,
  DISCORD_GATEWAY_OP,
  DISCORD_HELLO_TIMEOUT_MS,
  DISCORD_NON_RESUMABLE_CLOSE_CODES,
  DISCORD_READY_TIMEOUT_MS,
  DISCORD_REQUIRED_INTENTS,
  DiscordApiError,
  redactDiscordToken,
  type DiscordGatewayPayload,
  type DiscordReadyDispatch,
} from "./protocol.js";
import { fetchDiscordGatewayBotUrl } from "./rest.js";

const WS_OPEN = 1;
const MIN_HEARTBEAT_INTERVAL_MS = 50;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Minimal WHATWG WebSocket surface used by DiscordGatewayClient (compatible with Node 26 global WebSocket). */
export interface DiscordWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type DiscordWebSocketFactory = (url: string) => DiscordWebSocketLike;

export interface DiscordGatewayCallbacks {
  readonly onReady: (info: {
    readonly botUserId: string;
    readonly sessionId: string;
    readonly resumed: boolean;
  }) => Promise<void>;
  readonly onDisconnect?: () => void;
  readonly onDispatch: (eventType: string, data: unknown) => void;
  readonly onFatalError: (params: {
    readonly errorCode: string;
    readonly runtimeStatus: "auth_expired" | "error";
    readonly diagnostic: string;
  }) => Promise<void>;
  readonly onTransientError: (params: {
    readonly errorCode: string;
    readonly runtimeStatus: "error" | "cooldown";
    readonly cooldownUntil?: string;
  }) => Promise<void>;
}

export interface DiscordGatewayClientOptions {
  readonly bindingId: string;
  readonly botToken: string;
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly allowedGatewayOrigin?: string;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
  readonly webSocketFactory?: DiscordWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly invalidSessionDelayMs?: number;
  readonly helloTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly nowMs?: () => number;
}

function defaultWebSocketFactory(url: string): DiscordWebSocketLike {
  return new globalThis.WebSocket(url) as unknown as DiscordWebSocketLike;
}

function decodeWsMessageData(data: unknown): {
  readonly text: string | undefined;
  readonly bytes: number;
} {
  if (typeof data === "string") {
    return { text: data, bytes: textEncoder.encode(data).byteLength };
  }
  if (data instanceof ArrayBuffer) {
    return {
      text: textDecoder.decode(new Uint8Array(data)),
      bytes: data.byteLength,
    };
  }
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return { text: textDecoder.decode(view), bytes: view.byteLength };
  }
  return { text: undefined, bytes: 0 };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extractGatewayHost(wsUrl: string): string {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost"
      ? DISCORD_GATEWAY_HOST
      : host;
  } catch {
    return DISCORD_GATEWAY_HOST;
  }
}

/**
 * Pure-outbound Discord Gateway v10 WebSocket state machine.
 * Handles /gateway/bot discovery, jittered heartbeats, ACK zombie detection,
 * minimal DM+MESSAGE_CONTENT IDENTIFY, allowlisted resume_gateway_url RESUME,
 * RECONNECT / INVALID_SESSION, non-recoverable close codes (4004/4013/4014),
 * exponential backoff with jitter, and immediate AbortSignal / Air-Gapped teardown.
 */
export class DiscordGatewayClient {
  readonly #bindingId: string;
  readonly #botToken: string;
  readonly #baseOrigin: string;
  readonly #allowedOrigin: string | undefined;
  readonly #allowedGatewayOrigin: string | undefined;
  readonly #logger: JsonLogger;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: DiscordWebSocketFactory;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  readonly #invalidSessionDelayMs: number | undefined;
  readonly #helloTimeoutMs: number;
  readonly #readyTimeoutMs: number;

  #sessionId: string | undefined;
  #resumeGatewayUrl: string | undefined;
  #seq: number | null = null;
  #botUserId: string | undefined;
  #lastHeartbeatAckAt = 0;

  constructor(options: DiscordGatewayClientOptions) {
    this.#bindingId = options.bindingId;
    this.#botToken = options.botToken;
    this.#baseOrigin = options.baseOrigin;
    this.#allowedOrigin = options.allowedOrigin;
    this.#allowedGatewayOrigin = options.allowedGatewayOrigin;
    this.#logger = options.logger;
    this.#fetchImpl = options.fetchImpl;
    this.#wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#invalidSessionDelayMs = options.invalidSessionDelayMs;
    this.#helloTimeoutMs = Math.max(
      10,
      options.helloTimeoutMs ?? DISCORD_HELLO_TIMEOUT_MS,
    );
    this.#readyTimeoutMs = Math.max(
      10,
      options.readyTimeoutMs ?? DISCORD_READY_TIMEOUT_MS,
    );
  }

  get lastHeartbeatAckAt(): number {
    return this.#lastHeartbeatAckAt;
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  get seq(): number | null {
    return this.#seq;
  }

  #clearSession(): void {
    this.#sessionId = undefined;
    this.#resumeGatewayUrl = undefined;
    this.#seq = null;
  }

  async run(
    signal: AbortSignal,
    callbacks: DiscordGatewayCallbacks,
  ): Promise<void> {
    let consecutiveFailures = 0;

    while (!signal.aborted && !isNodeAirgapBlockingOutbound()) {
      let connectUrl: string;
      let shouldResume = false;
      try {
        if (this.#sessionId && this.#resumeGatewayUrl && this.#seq !== null) {
          connectUrl = assertSafeDiscordGatewayUrl(
            this.#resumeGatewayUrl,
            this.#allowedGatewayOrigin,
          );
          shouldResume = true;
        } else {
          connectUrl = await fetchDiscordGatewayBotUrl({
            baseOrigin: this.#baseOrigin,
            ...(this.#allowedOrigin
              ? { allowedOrigin: this.#allowedOrigin }
              : {}),
            ...(this.#allowedGatewayOrigin
              ? { allowedGatewayOrigin: this.#allowedGatewayOrigin }
              : {}),
            botToken: this.#botToken,
            abortSignal: signal,
            fetchImpl: this.#fetchImpl,
            sleepImpl: this.#sleepImpl,
          });
        }
      } catch (err) {
        if (signal.aborted || err instanceof AirgapBlockedError) return;
        if (err instanceof DiscordApiError && err.httpStatus === 401) {
          await callbacks.onFatalError({
            errorCode: "DISCORD_UNAUTHORIZED",
            runtimeStatus: "auth_expired",
            diagnostic:
              "Discord rejected the bot token during gateway discovery (HTTP 401).",
          });
          await waitForAbort(signal);
          return;
        }
        if (err instanceof DiscordApiError && err.httpStatus === 403) {
          await callbacks.onFatalError({
            errorCode: "DISCORD_FORBIDDEN",
            runtimeStatus: "error",
            diagnostic:
              "Discord denied access during gateway discovery (HTTP 403). Check your bot configuration in Discord Developer Portal.",
          });
          await waitForAbort(signal);
          return;
        }
        if (err instanceof DiscordApiError && err.httpStatus === 429) {
          const retrySec = Math.max(Math.ceil(err.retryAfterSec ?? 15), 1);
          await callbacks.onTransientError({
            errorCode: "DISCORD_RATE_LIMITED",
            runtimeStatus: "cooldown",
            cooldownUntil: new Date(
              this.#nowMs() + retrySec * 1000,
            ).toISOString(),
          });
          await this.#sleepImpl(retrySec * 1000, signal).catch(() => undefined);
          continue;
        }
        consecutiveFailures += 1;
        const backoffMs = computeDiscordBackoffMs(
          consecutiveFailures,
          this.#randomImpl,
        );
        this.#logger.log("warn", "channels.discord_gateway_discovery_failed", {
          binding_id: this.#bindingId,
          failures: consecutiveFailures,
          backoff_ms: backoffMs,
          error: redactDiscordToken(String(err), this.#botToken),
        });
        await callbacks.onTransientError({
          errorCode: "DISCORD_NETWORK_ERROR",
          runtimeStatus: "error",
        });
        await this.#sleepImpl(backoffMs, signal).catch(() => undefined);
        continue;
      }

      if (signal.aborted || isNodeAirgapBlockingOutbound()) return;

      const sessionResult = await this.#runConnection({
        connectUrl,
        shouldResume,
        signal,
        callbacks,
        onConnectedResetFailures: () => {
          consecutiveFailures = 0;
        },
      });

      if (
        signal.aborted ||
        isNodeAirgapBlockingOutbound() ||
        sessionResult.kind === "aborted"
      ) {
        return;
      }

      if (sessionResult.kind === "fatal") {
        await callbacks.onFatalError({
          errorCode: sessionResult.errorCode,
          runtimeStatus: sessionResult.runtimeStatus,
          diagnostic: sessionResult.diagnostic,
        });
        // Park until aborted (config update / disable / toggle / airgap) so
        // supervisor never respawns an infinite reconnect loop on 4004/4013/4014.
        await waitForAbort(signal);
        return;
      }

      if (sessionResult.kind === "reconnect_now") {
        const delayMs = sessionResult.delayMs ?? 0;
        if (delayMs > 0) {
          await this.#sleepImpl(delayMs, signal).catch(() => undefined);
        }
        continue;
      }

      consecutiveFailures += 1;
      if (consecutiveFailures >= 3 && this.#sessionId) {
        // After repeated close/network failures on a resume URL, drop the stale
        // session so the next attempt re-discovers /gateway/bot and re-IDENTIFYs.
        this.#clearSession();
      }
      const backoffMs = computeDiscordBackoffMs(
        consecutiveFailures,
        this.#randomImpl,
      );
      this.#logger.log("warn", "channels.discord_gateway_closed", {
        binding_id: this.#bindingId,
        close_code: sessionResult.closeCode,
        failures: consecutiveFailures,
        backoff_ms: backoffMs,
      });
      await callbacks.onTransientError({
        errorCode: "DISCORD_NETWORK_ERROR",
        runtimeStatus: "error",
      });
      await this.#sleepImpl(backoffMs, signal).catch(() => undefined);
    }
  }

  #runConnection(params: {
    readonly connectUrl: string;
    readonly shouldResume: boolean;
    readonly signal: AbortSignal;
    readonly callbacks: DiscordGatewayCallbacks;
    readonly onConnectedResetFailures: () => void;
  }): Promise<
    | { readonly kind: "aborted" }
    | {
        readonly kind: "fatal";
        readonly errorCode: string;
        readonly runtimeStatus: "auth_expired" | "error";
        readonly diagnostic: string;
      }
    | { readonly kind: "reconnect_now"; readonly delayMs?: number }
    | { readonly kind: "backoff"; readonly closeCode: number }
  > {
    const gatewayHost = extractGatewayHost(params.connectUrl);
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "sync", gatewayHost);
      return Promise.resolve({ kind: "aborted" });
    }

    let ws: DiscordWebSocketLike;
    try {
      ws = this.#wsFactory(params.connectUrl);
    } catch (err) {
      recordNodeNetworkActivity({
        source: "channel",
        kind: "sync",
        targetUrlOrHost: gatewayHost,
        boundary: "internet",
        sent: 0,
        received: 0,
        state: "failed",
      });
      this.#logger.log("warn", "channels.discord_ws_construct_failed", {
        binding_id: this.#bindingId,
        error: redactDiscordToken(String(err), this.#botToken),
      });
      return Promise.resolve({ kind: "backoff", closeCode: 1006 });
    }

    return new Promise((resolve) => {
      let settled = false;
      let helloReceived = false;
      let handshakeCompleted = false;
      let awaitingHeartbeatAck = false;
      let helloTimer: ReturnType<typeof setTimeout> | undefined;
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      let initialHeartbeatTimer: ReturnType<typeof setTimeout> | undefined;
      let periodicHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let plannedReconnect:
        | { readonly kind: "reconnect_now"; readonly delayMs?: number }
        | undefined;

      const clearHandshakeTimers = () => {
        if (helloTimer !== undefined) {
          clearTimeout(helloTimer);
          helloTimer = undefined;
        }
        if (readyTimer !== undefined) {
          clearTimeout(readyTimer);
          readyTimer = undefined;
        }
      };

      const clearHeartbeatTimers = () => {
        if (initialHeartbeatTimer !== undefined) {
          clearTimeout(initialHeartbeatTimer);
          initialHeartbeatTimer = undefined;
        }
        if (periodicHeartbeatTimer !== undefined) {
          clearInterval(periodicHeartbeatTimer);
          periodicHeartbeatTimer = undefined;
        }
      };

      const clearTimers = () => {
        clearHandshakeTimers();
        clearHeartbeatTimers();
      };

      const sendFrame = (payload: Record<string, unknown>): boolean => {
        if (
          settled ||
          params.signal.aborted ||
          isNodeAirgapBlockingOutbound() ||
          ws.readyState !== WS_OPEN
        ) {
          return false;
        }
        const serialized = JSON.stringify(payload);
        try {
          ws.send(serialized);
          recordNodeNetworkActivity({
            source: "channel",
            kind: "sync",
            targetUrlOrHost: gatewayHost,
            boundary: "internet",
            sent: textEncoder.encode(serialized).byteLength,
            received: 0,
            state: "complete",
          });
          return true;
        } catch {
          return false;
        }
      };

      const safeClose = (code: number, reason: string) => {
        try {
          ws.close(code, reason);
        } catch {
          // Ignore close errors on already-closing sockets.
        }
      };

      const finish = (
        result:
          | { readonly kind: "aborted" }
          | {
              readonly kind: "fatal";
              readonly errorCode: string;
              readonly runtimeStatus: "auth_expired" | "error";
              readonly diagnostic: string;
            }
          | { readonly kind: "reconnect_now"; readonly delayMs?: number }
          | { readonly kind: "backoff"; readonly closeCode: number },
      ) => {
        if (settled) return;
        settled = true;
        clearTimers();
        params.signal.removeEventListener("abort", onAbort);
        offAirgap();
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        params.callbacks.onDisconnect?.();
        resolve(result);
      };

      const onAbort = () => {
        clearTimers();
        safeClose(1000, "shutdown");
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: gatewayHost,
          boundary: "internet",
          sent: 0,
          received: 0,
          state: "cancelled",
        });
        finish({ kind: "aborted" });
      };

      const offAirgap = onNodeAirgapChange((blocking) => {
        if (blocking) {
          recordNodeAirgapBlocked("channel", "sync", gatewayHost);
          onAbort();
        }
      });

      if (params.signal.aborted || isNodeAirgapBlockingOutbound()) {
        onAbort();
        return;
      }
      params.signal.addEventListener("abort", onAbort, { once: true });

      helloTimer = setTimeout(() => {
        helloTimer = undefined;
        if (settled || helloReceived || params.signal.aborted) return;
        this.#logger.log("warn", "channels.discord_gateway_hello_timeout", {
          binding_id: this.#bindingId,
          timeout_ms: this.#helloTimeoutMs,
        });
        clearTimers();
        safeClose(4000, "hello timeout");
        finish({ kind: "backoff", closeCode: 4000 });
      }, this.#helloTimeoutMs);
      helloTimer.unref?.();

      const sendScheduledHeartbeat = () => {
        if (settled || params.signal.aborted) return;
        if (awaitingHeartbeatAck) {
          this.#logger.log("warn", "channels.discord_heartbeat_zombie", {
            binding_id: this.#bindingId,
          });
          clearTimers();
          // Non-1000 close preserves the Discord session for RESUME.
          plannedReconnect = { kind: "reconnect_now" };
          safeClose(4000, "heartbeat timeout");
          finish({ kind: "reconnect_now" });
          return;
        }
        awaitingHeartbeatAck = true;
        sendFrame({ op: DISCORD_GATEWAY_OP.HEARTBEAT, d: this.#seq });
      };

      const startHeartbeat = (intervalMs: number) => {
        clearHeartbeatTimers();
        const clamped = Math.max(MIN_HEARTBEAT_INTERVAL_MS, intervalMs);
        awaitingHeartbeatAck = false;
        this.#lastHeartbeatAckAt = Date.now();
        const jitter = 0.1 + Math.min(Math.max(this.#randomImpl(), 0), 1) * 0.8;
        const firstDelay = Math.max(10, Math.floor(clamped * jitter));
        initialHeartbeatTimer = setTimeout(() => {
          initialHeartbeatTimer = undefined;
          sendScheduledHeartbeat();
          if (settled || params.signal.aborted) return;
          periodicHeartbeatTimer = setInterval(sendScheduledHeartbeat, clamped);
          periodicHeartbeatTimer.unref?.();
        }, firstDelay);
        initialHeartbeatTimer.unref?.();
      };

      ws.onopen = () => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: gatewayHost,
          boundary: "internet",
          sent: 0,
          received: 0,
          state: "active",
        });
      };

      ws.onmessage = (event) => {
        if (settled || params.signal.aborted) return;
        const { text, bytes } = decodeWsMessageData(event.data);
        if (bytes > 0) {
          recordNodeNetworkActivity({
            source: "channel",
            kind: "sync",
            targetUrlOrHost: gatewayHost,
            boundary: "internet",
            sent: 0,
            received: bytes,
            state: "complete",
          });
        }
        if (!text) return;

        let payload: DiscordGatewayPayload;
        try {
          const parsed: unknown = JSON.parse(text);
          if (!isRecord(parsed) || typeof parsed.op !== "number") return;
          payload = parsed as unknown as DiscordGatewayPayload;
        } catch {
          return;
        }

        if (typeof payload.s === "number" && Number.isSafeInteger(payload.s)) {
          this.#seq = payload.s;
        }

        switch (payload.op) {
          case DISCORD_GATEWAY_OP.HELLO: {
            helloReceived = true;
            clearHandshakeTimers();
            const rawInterval = isRecord(payload.d)
              ? payload.d.heartbeat_interval
              : undefined;
            if (
              typeof rawInterval === "number" &&
              Number.isFinite(rawInterval) &&
              rawInterval > 0
            ) {
              startHeartbeat(rawInterval);
            }
            const handshakeSent =
              params.shouldResume && this.#sessionId && this.#seq !== null
                ? sendFrame({
                    op: DISCORD_GATEWAY_OP.RESUME,
                    d: {
                      token: this.#botToken,
                      session_id: this.#sessionId,
                      seq: this.#seq,
                    },
                  })
                : sendFrame({
                    op: DISCORD_GATEWAY_OP.IDENTIFY,
                    d: {
                      token: this.#botToken,
                      intents: DISCORD_REQUIRED_INTENTS,
                      properties: {
                        os: process.platform,
                        browser: "lingerx",
                        device: "lingerx",
                      },
                    },
                  });
            if (!handshakeSent) {
              clearTimers();
              safeClose(4000, "handshake send failed");
              finish({ kind: "backoff", closeCode: 4000 });
              break;
            }
            if (!handshakeCompleted) {
              readyTimer = setTimeout(() => {
                readyTimer = undefined;
                if (settled || handshakeCompleted || params.signal.aborted) {
                  return;
                }
                this.#logger.log(
                  "warn",
                  "channels.discord_gateway_ready_timeout",
                  {
                    binding_id: this.#bindingId,
                    should_resume: params.shouldResume,
                    timeout_ms: this.#readyTimeoutMs,
                  },
                );
                clearTimers();
                safeClose(4000, "ready timeout");
                finish({ kind: "backoff", closeCode: 4000 });
              }, this.#readyTimeoutMs);
              readyTimer.unref?.();
            }
            break;
          }
          case DISCORD_GATEWAY_OP.HEARTBEAT: {
            sendFrame({ op: DISCORD_GATEWAY_OP.HEARTBEAT, d: this.#seq });
            break;
          }
          case DISCORD_GATEWAY_OP.HEARTBEAT_ACK: {
            awaitingHeartbeatAck = false;
            this.#lastHeartbeatAckAt = Date.now();
            break;
          }
          case DISCORD_GATEWAY_OP.RECONNECT: {
            clearTimers();
            plannedReconnect = { kind: "reconnect_now" };
            safeClose(4000, "server requested reconnect");
            finish({ kind: "reconnect_now" });
            break;
          }
          case DISCORD_GATEWAY_OP.INVALID_SESSION: {
            const resumable = payload.d === true;
            clearTimers();
            if (!resumable) {
              this.#clearSession();
            }
            const delayMs =
              this.#invalidSessionDelayMs ??
              Math.round(1_000 + this.#randomImpl() * 4_000);
            plannedReconnect = { kind: "reconnect_now", delayMs };
            safeClose(resumable ? 4000 : 1000, "invalid session");
            finish({ kind: "reconnect_now", delayMs });
            break;
          }
          case DISCORD_GATEWAY_OP.DISPATCH: {
            const eventType = typeof payload.t === "string" ? payload.t : "";
            if (eventType === "READY" && isRecord(payload.d)) {
              handshakeCompleted = true;
              clearHandshakeTimers();
              const ready = payload.d as DiscordReadyDispatch;
              if (typeof ready.session_id === "string" && ready.session_id) {
                this.#sessionId = ready.session_id.trim();
              }
              if (typeof ready.user?.id === "string" && ready.user.id.trim()) {
                this.#botUserId = ready.user.id.trim();
              }
              if (
                typeof ready.resume_gateway_url === "string" &&
                ready.resume_gateway_url.trim()
              ) {
                try {
                  this.#resumeGatewayUrl = assertSafeDiscordGatewayUrl(
                    ready.resume_gateway_url,
                    this.#allowedGatewayOrigin,
                  );
                } catch {
                  this.#logger.log(
                    "warn",
                    "channels.discord_untrusted_resume_gateway_url",
                    { binding_id: this.#bindingId },
                  );
                  this.#resumeGatewayUrl = undefined;
                }
              }
              params.onConnectedResetFailures();
              void params.callbacks
                .onReady({
                  botUserId: this.#botUserId ?? "",
                  sessionId: this.#sessionId ?? "",
                  resumed: false,
                })
                .catch(() => undefined);
            } else if (eventType === "RESUMED") {
              handshakeCompleted = true;
              clearHandshakeTimers();
              params.onConnectedResetFailures();
              void params.callbacks
                .onReady({
                  botUserId: this.#botUserId ?? "",
                  sessionId: this.#sessionId ?? "",
                  resumed: true,
                })
                .catch(() => undefined);
            } else if (eventType) {
              params.callbacks.onDispatch(eventType, payload.d);
            }
            break;
          }
          default:
            break;
        }
      };

      ws.onerror = () => {
        // Error events are always followed by onclose on WHATWG WebSockets.
      };

      ws.onclose = (event) => {
        if (settled) return;
        const code = typeof event?.code === "number" ? event.code : 1006;
        if (params.signal.aborted || isNodeAirgapBlockingOutbound()) {
          finish({ kind: "aborted" });
          return;
        }
        const fatal = classifyDiscordFatalClose(code);
        if (fatal) {
          this.#clearSession();
          finish({
            kind: "fatal",
            errorCode: fatal.errorCode,
            runtimeStatus: fatal.runtimeStatus,
            diagnostic: fatal.diagnostic,
          });
          return;
        }
        if (DISCORD_NON_RESUMABLE_CLOSE_CODES.has(code)) {
          this.#clearSession();
        }
        if (plannedReconnect) {
          finish(plannedReconnect);
          return;
        }
        finish({ kind: "backoff", closeCode: code });
      };
    });
  }
}
