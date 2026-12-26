import { sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import { computeJitteredBackoffMs } from "../../channel-resilience-lingerx.js";
import {
  assertSafeFeishuApiUrl,
  assertSafeFeishuWsUrl,
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_FRAGMENT_TTL_MS,
  FEISHU_MAX_FRAGMENT_BYTES,
  FEISHU_MAX_FRAGMENT_ENTRIES,
  FEISHU_WS_CONNECT_TIMEOUT_MS,
  FEISHU_WS_DEFAULT_PING_MS,
  FEISHU_WS_PING_MAX_MS,
  FEISHU_WS_PING_MIN_MS,
  FeishuPermanentError,
  framePayloadJson,
  feishuApiOrigin,
  type FeishuFrame,
  type FeishuRegion,
} from "./protocol.js";
import { FeishuTransientError, readFeishuResponseJson } from "./rest.js";

export { FeishuPermanentError } from "./protocol.js";

const WS_OPEN = 1;
const FEISHU_WS_HEALTHY_DWELL_MS = 5_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function parseRetryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.min(numeric, 60);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1_000);
    return deltaSec >= 0 ? Math.min(deltaSec, 60) : 0;
  }
  return undefined;
}

export interface FeishuWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type FeishuWebSocketFactory = (url: string) => FeishuWebSocketLike;

export interface FeishuWsEndpointResult {
  readonly url: string;
  readonly clientConfig?: Record<string, unknown>;
}

export async function fetchFeishuWsEndpoint(options: {
  readonly region: FeishuRegion;
  readonly appId: string;
  readonly appSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<FeishuWsEndpointResult> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "sync", feishuApiOrigin(options.region));
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Feishu WebSocket is blocked.",
    );
  }
  const origin = options.baseOriginOverride ?? feishuApiOrigin(options.region);
  const endpoint = assertSafeFeishuApiUrl(
    new URL("/callback/ws/endpoint", origin).toString(),
    options.region,
    options.baseOriginOverride,
  );
  const signal = options.signal
    ? AbortSignal.any([
        options.signal,
        AbortSignal.timeout(FEISHU_WS_CONNECT_TIMEOUT_MS),
      ])
    : AbortSignal.timeout(FEISHU_WS_CONNECT_TIMEOUT_MS);
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted) {
      recordNodeAirgapBlocked("channel", "sync", new URL(endpoint).hostname);
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Feishu endpoint request aborted.",
        ),
      );
    }
  });
  const mergedSignal = AbortSignal.any([signal, controller.signal]);
  const body = JSON.stringify({
    AppID: options.appId,
    AppSecret: options.appSecret,
  });
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body,
      signal: mergedSignal,
    });
  } catch (error) {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    if (error instanceof AirgapBlockedError) throw error;
    throw new Error("Could not reach the Feishu long-connection endpoint", {
      cause: error,
    });
  }
  if (
    response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    const retryAfterSec = parseRetryAfterSeconds(response);
    await response.body?.cancel().catch(() => undefined);
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received: 0,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    throw new FeishuTransientError(
      `Feishu long-connection endpoint returned HTTP ${String(response.status)}`,
      retryAfterSec,
    );
  }
  let json: Record<string, unknown>;
  let received = 0;
  try {
    const result =
      await readFeishuResponseJson<Record<string, unknown>>(response);
    json = result.value;
    received = result.receivedBytes;
  } catch {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    if (!response.ok) {
      if (response.status === 401) {
        throw new FeishuPermanentError(
          "FEISHU_UNAUTHORIZED",
          "Feishu rejected the App ID or App Secret.",
        );
      }
      if (response.status === 403) {
        throw new FeishuPermanentError(
          "FEISHU_LONG_CONNECTION_DISABLED",
          "Enable Feishu's long connection event mode and publish the app.",
        );
      }
      if (response.status >= 400 && response.status < 500) {
        throw new FeishuPermanentError(
          "FEISHU_CONFIGURATION_ERROR",
          "Feishu rejected long-connection startup. Verify region, app status, bot capability, permissions, and event mode.",
        );
      }
    }
    throw new FeishuPermanentError(
      "FEISHU_WS_ENDPOINT_INVALID",
      "Feishu returned an invalid long-connection response.",
    );
  }
  if (!response.ok) {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    const code = typeof json.code === "number" ? json.code : undefined;
    if (code === 99991663 || response.status === 401) {
      throw new FeishuPermanentError(
        "FEISHU_UNAUTHORIZED",
        "Feishu rejected the App ID or App Secret.",
      );
    }
    if (code === 99991671 || response.status === 403) {
      throw new FeishuPermanentError(
        "FEISHU_LONG_CONNECTION_DISABLED",
        "Enable Feishu's long connection event mode and publish the app.",
      );
    }
    if (response.status >= 400 && response.status < 500) {
      throw new FeishuPermanentError(
        "FEISHU_CONFIGURATION_ERROR",
        "Feishu rejected long-connection startup. Verify region, app status, bot capability, permissions, and event mode.",
      );
    }
    throw new FeishuTransientError(
      "Feishu could not start the long connection",
      parseRetryAfterSeconds(response),
    );
  }
  const url =
    typeof json.URL === "string"
      ? json.URL
      : typeof json.url === "string"
        ? json.url
        : "";
  if (!url) {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    const code = typeof json.code === "number" ? json.code : undefined;
    if (code === 99991400 || code === 11232) {
      throw new FeishuTransientError(
        "Feishu rate-limited long-connection startup",
        parseRetryAfterSeconds(response),
      );
    }
    throw new FeishuPermanentError(
      "FEISHU_WS_ENDPOINT_INVALID",
      "Feishu did not return a WebSocket URL.",
    );
  }
  try {
    const result = {
      url: assertSafeFeishuWsUrl(url, options.region),
      ...(json.ClientConfig &&
      typeof json.ClientConfig === "object" &&
      !Array.isArray(json.ClientConfig)
        ? { clientConfig: json.ClientConfig as Record<string, unknown> }
        : {}),
    };
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received,
      state: mergedSignal.aborted ? "cancelled" : "complete",
    });
    return result;
  } catch (error) {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "sync",
      targetUrlOrHost: new URL(endpoint).hostname,
      sent: textEncoder.encode(body).byteLength,
      received,
      state: mergedSignal.aborted ? "cancelled" : "failed",
    });
    throw error;
  }
}

function decodeSocketData(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === "string") return textEncoder.encode(data);
  return undefined;
}

interface FragmentState {
  readonly sum: number;
  readonly chunks: Map<number, Uint8Array>;
  readonly createdAt: number;
  bytes: number;
}

/** Bounded and TTL-backed reassembly of Feishu's fragmented data frames. */
export class FeishuFragmentAssembler {
  readonly #entries = new Map<string, FragmentState>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #ttlMs: number;

  constructor(
    options: {
      readonly maxEntries?: number;
      readonly maxBytes?: number;
      readonly ttlMs?: number;
    } = {},
  ) {
    this.#maxEntries = options.maxEntries ?? FEISHU_MAX_FRAGMENT_ENTRIES;
    this.#maxBytes = options.maxBytes ?? FEISHU_MAX_FRAGMENT_BYTES;
    this.#ttlMs = options.ttlMs ?? FEISHU_FRAGMENT_TTL_MS;
  }

  add(
    value: Record<string, unknown>,
    now = Date.now(),
  ): Uint8Array | undefined {
    this.prune(now);
    const sum = Number(value.sum ?? 1);
    const seq = Number(value.seq ?? 0);
    const messageId =
      typeof value.message_id === "string"
        ? value.message_id
        : typeof value.messageId === "string"
          ? value.messageId
          : "";
    const raw = value.payload ?? value.data;
    const payload =
      typeof raw === "string" ? textEncoder.encode(raw) : decodeSocketData(raw);
    if (
      !Number.isSafeInteger(sum) ||
      sum < 1 ||
      sum > 256 ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      seq >= sum ||
      !messageId ||
      !payload
    )
      return undefined;
    if (
      payload.byteLength > this.#maxBytes ||
      payload.byteLength + this.totalBytes() > this.#maxBytes
    )
      return undefined;
    let state = this.#entries.get(messageId);
    if (!state) {
      if (this.#entries.size >= this.#maxEntries)
        this.#entries.delete(this.#entries.keys().next().value as string);
      state = { sum, chunks: new Map(), createdAt: now, bytes: 0 };
      this.#entries.set(messageId, state);
    }
    if (state.sum !== sum) {
      this.#entries.delete(messageId);
      return undefined;
    }
    if (!state.chunks.has(seq)) {
      state.chunks.set(seq, payload);
      state.bytes += payload.byteLength;
    }
    if (state.chunks.size !== state.sum) return undefined;
    const combined = new Uint8Array(state.bytes);
    let offset = 0;
    for (let index = 0; index < state.sum; index += 1) {
      const chunk = state.chunks.get(index);
      if (!chunk) return undefined;
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.#entries.delete(messageId);
    return combined;
  }

  prune(now = Date.now()): void {
    for (const [id, state] of this.#entries) {
      if (now - state.createdAt > this.#ttlMs) this.#entries.delete(id);
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }

  private totalBytes(): number {
    let total = 0;
    for (const state of this.#entries.values()) total += state.bytes;
    return total;
  }
}

export interface FeishuWsClientOptions {
  readonly bindingId: string;
  readonly region: FeishuRegion;
  readonly appId: string;
  readonly appSecret: string;
  readonly logger: JsonLogger;
  readonly fetchImpl: typeof fetch;
  readonly webSocketFactory?: FeishuWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly nowMs?: () => number;
  readonly healthyDwellMs?: number;
  readonly connectTimeoutMs?: number;
  readonly baseOriginOverride?: string;
  readonly onData: (
    frame: FeishuFrame,
    payload: Record<string, unknown>,
  ) => Promise<void> | void;
  readonly onFatalError: (error: FeishuPermanentError) => Promise<void> | void;
  readonly onConnected?: () => Promise<void> | void;
  readonly onDisconnected?: () => void;
}

function defaultWebSocketFactory(url: string): FeishuWebSocketLike {
  return new globalThis.WebSocket(url) as unknown as FeishuWebSocketLike;
}

function payloadObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(textDecoder.decode(bytes)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function pingInterval(
  clientConfig: Record<string, unknown> | undefined,
): number {
  const value = Number(
    clientConfig?.PingInterval ??
      clientConfig?.ping_interval ??
      FEISHU_WS_DEFAULT_PING_MS / 1000,
  );
  const milliseconds = value > 1000 ? value : value * 1000;
  return Math.min(
    FEISHU_WS_PING_MAX_MS,
    Math.max(
      FEISHU_WS_PING_MIN_MS,
      Number.isFinite(milliseconds) ? milliseconds : FEISHU_WS_DEFAULT_PING_MS,
    ),
  );
}

/** Feishu pbbp2 WebSocket client with bounded fragments, heartbeat and abort teardown. */
export class FeishuWsClient {
  readonly #options: FeishuWsClientOptions;
  readonly #wsFactory: FeishuWebSocketFactory;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  readonly #healthyDwellMs: number;
  readonly #connectTimeoutMs: number;
  readonly #assembler = new FeishuFragmentAssembler();
  #socket: FeishuWebSocketLike | undefined;
  #connectTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #lastPongAt = 0;
  #pingMs = FEISHU_WS_DEFAULT_PING_MS;
  #sequence = 1;

  constructor(options: FeishuWsClientOptions) {
    this.#options = options;
    this.#wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#healthyDwellMs = Math.max(
      0,
      options.healthyDwellMs ?? FEISHU_WS_HEALTHY_DWELL_MS,
    );
    this.#connectTimeoutMs = Math.max(
      10,
      options.connectTimeoutMs ?? FEISHU_WS_CONNECT_TIMEOUT_MS,
    );
  }

  async start(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted && !isNodeAirgapBlockingOutbound()) {
      let openedAtMs: number | undefined;
      const isHealthySession = (): boolean =>
        openedAtMs !== undefined &&
        this.#nowMs() - openedAtMs >= this.#healthyDwellMs;
      try {
        const endpoint = await fetchFeishuWsEndpoint({
          region: this.#options.region,
          appId: this.#options.appId,
          appSecret: this.#options.appSecret,
          fetchImpl: this.#options.fetchImpl,
          signal,
          ...(this.#options.baseOriginOverride
            ? { baseOriginOverride: this.#options.baseOriginOverride }
            : {}),
        });
        await this.#runSocket(
          endpoint.url,
          endpoint.clientConfig,
          signal,
          () => {
            if (openedAtMs === undefined) openedAtMs = this.#nowMs();
          },
        );
        if (signal.aborted || isNodeAirgapBlockingOutbound()) return;
        if (isHealthySession()) {
          failures = 0;
          const baseDelayMs = computeJitteredBackoffMs({
            attempt: 1,
            baseMs: 1_000,
            maxMs: 60_000,
            random: this.#randomImpl,
          });
          await this.#sleepImpl(baseDelayMs, signal).catch(() => undefined);
        } else {
          failures += 1;
          const backoffMs = computeJitteredBackoffMs({
            attempt: failures,
            baseMs: 1_000,
            maxMs: 60_000,
            random: this.#randomImpl,
          });
          this.#options.logger.log("warn", "channels.feishu_ws_reconnect", {
            binding_id: this.#options.bindingId,
            failures,
            backoff_ms: backoffMs,
          });
          await this.#sleepImpl(backoffMs, signal).catch(() => undefined);
        }
      } catch (error) {
        this.#closeSocket();
        if (signal.aborted || error instanceof AirgapBlockedError) return;
        if (error instanceof FeishuPermanentError) {
          await this.#options.onFatalError(error);
          return;
        }
        failures = isHealthySession() ? 1 : failures + 1;
        const backoffMs = computeJitteredBackoffMs({
          attempt: failures,
          baseMs: 1_000,
          maxMs: 60_000,
          random: this.#randomImpl,
        });
        const retryAfterMs =
          error instanceof FeishuTransientError &&
          error.retryAfterSec !== undefined
            ? Math.round(error.retryAfterSec * 1_000)
            : 0;
        const delayMs = Math.max(backoffMs, retryAfterMs);
        this.#options.logger.log("warn", "channels.feishu_ws_reconnect", {
          binding_id: this.#options.bindingId,
          failures,
          backoff_ms: delayMs,
        });
        await this.#sleepImpl(delayMs, signal).catch(() => undefined);
      }
    }
  }

  close(): void {
    this.#closeSocket();
  }

  #runSocket(
    url: string,
    clientConfig: Record<string, unknown> | undefined,
    signal: AbortSignal,
    onOpened: () => void,
  ): Promise<void> {
    this.#pingMs = pingInterval(clientConfig);
    this.#lastPongAt = Date.now();
    const socketHost = new URL(url).hostname;
    return new Promise<void>((resolve, reject) => {
      let socket: FeishuWebSocketLike;
      try {
        socket = this.#wsFactory(url);
      } catch (error) {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: 0,
          received: 0,
          state: "failed",
        });
        reject(error);
        return;
      }
      this.#socket = socket;
      let settled = false;
      let sentBytes = 0;
      let receivedBytes = 0;
      const clearConnectTimer = (): void => {
        if (this.#connectTimer !== undefined) {
          clearTimeout(this.#connectTimer);
          this.#connectTimer = undefined;
        }
      };
      const safeCloseSocket = (code: number, reason: string): void => {
        try {
          socket.close(code, reason);
        } catch {
          // Ignore close errors on already-closed sockets.
        }
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        this.#stopHeartbeat();
        offAirgap();
        signal.removeEventListener("abort", abort);
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        if (this.#socket === socket) this.#socket = undefined;
        this.#options.onDisconnected?.();
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: sentBytes,
          received: receivedBytes,
          state: error ? "failed" : "complete",
        });
        if (error) reject(error);
        else resolve();
      };
      const abort = (): void => {
        clearConnectTimer();
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: sentBytes,
          received: receivedBytes,
          state: "cancelled",
        });
        safeCloseSocket(1000, "aborted");
        finish();
      };
      const offAirgap = onNodeAirgapChange((blocking) => {
        if (blocking) abort();
      });
      this.#connectTimer = setTimeout(() => {
        this.#connectTimer = undefined;
        if (settled || signal.aborted) return;
        safeCloseSocket(4000, "connect timeout");
        finish(new Error("Feishu WebSocket handshake timed out"));
      }, this.#connectTimeoutMs);
      this.#connectTimer.unref?.();
      const sendFrame = (frame: FeishuFrame): void => {
        if (socket.readyState !== WS_OPEN) return;
        const bytes = encodeFeishuFrame(frame);
        socket.send(bytes);
        sentBytes += bytes.byteLength;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: bytes.byteLength,
          received: 0,
          state: "complete",
        });
      };
      const onMessage = (event: { readonly data: unknown }): void => {
        const bytes = decodeSocketData(event.data);
        if (!bytes) return;
        receivedBytes += bytes.byteLength;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: 0,
          received: bytes.byteLength,
          state: "complete",
        });
        let frame: FeishuFrame;
        try {
          frame = decodeFeishuFrame(bytes);
        } catch {
          return;
        }
        const raw = framePayloadJson(frame);
        if (!raw) return;
        if (frame.method === 0) {
          const typeValue = raw.type ?? raw.Type;
          const type =
            typeof typeValue === "string" ? typeValue.toLowerCase() : "";
          if (type === "pong") this.#lastPongAt = Date.now();
          if (raw.ClientConfig && typeof raw.ClientConfig === "object") {
            this.#pingMs = pingInterval(
              raw.ClientConfig as Record<string, unknown>,
            );
            this.#startHeartbeat(sendFrame);
          }
          if (type === "ping") {
            sendFrame({
              ...frame,
              method: 0,
              payload: textEncoder.encode(JSON.stringify({ type: "pong" })),
            });
          }
          return;
        }
        if (frame.method !== 1) return;
        const combined = this.#assembler.add(raw);
        const payload = payloadObject(combined ?? frame.payload);
        if (!payload) return;
        const ack = {
          ...frame,
          payload: textEncoder.encode(JSON.stringify({ code: 200 })),
        };
        sendFrame(ack);
        void this.#options.onData(frame, payload);
      };
      socket.onopen = () => {
        clearConnectTimer();
        onOpened();
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: 0,
          received: 0,
          state: "active",
        });
        void this.#options.onConnected?.();
        this.#startHeartbeat(sendFrame);
      };
      socket.onmessage = onMessage;
      socket.onerror = () => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: sentBytes,
          received: receivedBytes,
          state: "failed",
        });
        finish(new Error("Feishu WebSocket error"));
      };
      socket.onclose = (event) => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: socketHost,
          boundary: "internet",
          sent: sentBytes,
          received: receivedBytes,
          state: event.code === 1000 ? "complete" : "failed",
        });
        if (event.code === 4000) {
          finish(new Error("Feishu WebSocket heartbeat timed out"));
        } else if (event.code && event.code >= 4000) {
          finish(
            new FeishuPermanentError(
              "FEISHU_WS_CLOSED",
              "Feishu closed the long connection",
            ),
          );
        } else {
          finish();
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  #startHeartbeat(sendFrame: (frame: FeishuFrame) => void): void {
    this.#stopHeartbeat();
    this.#heartbeatTimer = setInterval(() => {
      if (!this.#socket || this.#socket.readyState !== WS_OPEN) return;
      if (Date.now() - this.#lastPongAt > this.#pingMs * 2) {
        this.#socket.close(4000, "heartbeat timeout");
        return;
      }
      sendFrame({
        seqId: this.#sequence++,
        logId: 0,
        service: 0,
        method: 0,
        headers: [],
        payloadEncoding: "json",
        payloadType: "ping",
        payload: textEncoder.encode(JSON.stringify({ type: "ping" })),
      });
    }, this.#pingMs);
    this.#heartbeatTimer.unref?.();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
  }

  #closeSocket(): void {
    if (this.#connectTimer !== undefined) {
      clearTimeout(this.#connectTimer);
      this.#connectTimer = undefined;
    }
    this.#stopHeartbeat();
    this.#assembler.clear();
    if (this.#socket) {
      const socket = this.#socket;
      this.#socket = undefined;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, "stopped");
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }
}
