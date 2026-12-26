import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import {
  assertSafeSlackWsUrl,
  SLACK_API_HOST,
  SLACK_WS_CONNECT_TIMEOUT_MS,
  SLACK_WS_RECONNECT_BASE_MS,
  SLACK_WS_RECONNECT_MAX_MS,
  SlackPermanentError,
  type SlackEnvelope,
} from "./protocol.js";
import { fetchSlackSocketUrl } from "./rest.js";

const WS_OPEN = 1;
const SLACK_WS_HEALTHY_DWELL_MS = 5_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface SlackWebSocketLike {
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

export type SlackWebSocketFactory = (url: string) => SlackWebSocketLike;

export interface SlackSocketClientOptions {
  readonly bindingId: string;
  readonly appToken: string;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: SlackWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly nowMs?: () => number;
  readonly healthyDwellMs?: number;
  readonly baseOriginOverride?: string;
  readonly pingIntervalMs?: number;
  readonly connectTimeoutMs?: number;
  readonly onConnected?: () => void;
  readonly onDisconnected?: () => void;
  readonly onEnvelope: (envelope: SlackEnvelope) => void;
  readonly onFatalError: (error: SlackPermanentError) => Promise<void>;
}

function defaultWebSocketFactory(url: string): SlackWebSocketLike {
  return new globalThis.WebSocket(url) as unknown as SlackWebSocketLike;
}

function decodeMessage(data: unknown): {
  readonly text?: string;
  readonly bytes: number;
} {
  if (typeof data === "string")
    return { text: data, bytes: textEncoder.encode(data).byteLength };
  if (data instanceof ArrayBuffer)
    return {
      text: textDecoder.decode(new Uint8Array(data)),
      bytes: data.byteLength,
    };
  if (ArrayBuffer.isView(data)) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return { text: textDecoder.decode(bytes), bytes: bytes.byteLength };
  }
  return { bytes: 0 };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function backoff(failure: number, random: () => number): number {
  const cap = Math.min(
    SLACK_WS_RECONNECT_MAX_MS,
    SLACK_WS_RECONNECT_BASE_MS * 2 ** Math.min(8, failure),
  );
  return Math.floor(cap * (0.75 + Math.max(0, Math.min(1, random())) * 0.5));
}

function permanentForDisconnect(
  code: string | undefined,
  reason: string | undefined,
): SlackPermanentError | undefined {
  const text = `${code ?? ""} ${reason ?? ""}`.toLowerCase();
  if (
    /(invalid_auth|token_revoked|account_inactive|not_allowed_token_type|missing_scope)/u.test(
      text,
    )
  )
    return new SlackPermanentError(
      "SLACK_AUTH_REJECTED",
      "Slack permanently rejected the Socket Mode token.",
    );
  if (text.includes("link_disabled"))
    return new SlackPermanentError(
      "SLACK_SOCKET_MODE_DISABLED",
      "Slack disabled this Socket Mode connection. Enable Socket Mode and reconnect.",
    );
  return undefined;
}

/** Slack Socket Mode websocket lifecycle with bounded reconnect and AirGap abort. */
export class SlackSocketClient {
  readonly #options: SlackSocketClientOptions;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: SlackWebSocketFactory;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: () => number;
  readonly #healthyDwellMs: number;
  #ws: SlackWebSocketLike | undefined;
  #connectionClose: (() => void) | undefined;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #connectTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: SlackSocketClientOptions) {
    this.#options = options;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? sleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#healthyDwellMs = Math.max(
      0,
      options.healthyDwellMs ?? SLACK_WS_HEALTHY_DWELL_MS,
    );
  }

  close(): void {
    if (this.#connectTimer !== undefined) clearTimeout(this.#connectTimer);
    this.#connectTimer = undefined;
    if (this.#pingTimer !== undefined) clearInterval(this.#pingTimer);
    this.#pingTimer = undefined;
    const ws = this.#ws;
    this.#ws = undefined;
    const closeConnection = this.#connectionClose;
    if (closeConnection) {
      closeConnection();
      return;
    }
    if (ws) {
      try {
        ws.close(1000, "shutdown");
      } catch {
        /* already closed */
      }
      recordNodeNetworkActivity({
        source: "channel",
        kind: "socket_close",
        targetUrlOrHost: SLACK_API_HOST,
        state: "cancelled",
      });
    }
  }

  async start(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted && !isNodeAirgapBlockingOutbound()) {
      let endpoint: string;
      try {
        endpoint = assertSafeSlackWsUrl(
          await fetchSlackSocketUrl({
            appToken: this.#options.appToken,
            fetchImpl: this.#fetchImpl,
            signal,
            baseOriginOverride: this.#options.baseOriginOverride,
          }),
        );
      } catch (error) {
        if (signal.aborted || isNodeAirgapBlockingOutbound()) return;
        if (error instanceof SlackPermanentError) {
          await this.#options.onFatalError(error);
          await waitForAbort(signal);
          return;
        }
        failures += 1;
        await this.#sleepImpl(
          backoff(failures, this.#randomImpl),
          signal,
        ).catch(() => undefined);
        continue;
      }
      const result = await this.#connect(endpoint, signal);
      if (result === "aborted") return;
      if (result instanceof SlackPermanentError) {
        await this.#options.onFatalError(result);
        await waitForAbort(signal);
        return;
      }
      if (result === "disconnected") {
        failures = 0;
      } else {
        failures += 1;
      }
      await this.#sleepImpl(backoff(failures, this.#randomImpl), signal).catch(
        () => undefined,
      );
    }
  }

  async #connect(
    endpoint: string,
    signal: AbortSignal,
  ): Promise<"aborted" | "closed" | "disconnected" | SlackPermanentError> {
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "socket", SLACK_API_HOST);
      return "aborted";
    }
    let ws: SlackWebSocketLike;
    try {
      ws = this.#wsFactory(endpoint);
    } catch {
      recordNodeNetworkActivity({
        source: "channel",
        kind: "socket_error",
        targetUrlOrHost: SLACK_API_HOST,
        state: "failed",
      });
      return "closed";
    }
    this.#ws = ws;
    let host: string;
    try {
      host = new URL(endpoint).hostname;
    } catch {
      try {
        ws.close(1000, "invalid-endpoint");
      } catch {
        /* ignored */
      }
      recordNodeNetworkActivity({
        source: "channel",
        kind: "socket_close",
        targetUrlOrHost: SLACK_API_HOST,
        state: "cancelled",
      });
      return new SlackPermanentError(
        "SLACK_SOCKET_URL_UNTRUSTED",
        "Slack returned an invalid Socket Mode WebSocket URL.",
      );
    }
    recordNodeNetworkActivity({
      source: "channel",
      kind: "socket_connect",
      targetUrlOrHost: host,
      state: "active",
    });
    return new Promise((resolve) => {
      let settled = false;
      let helloReceivedAtMs: number | undefined;
      let closeRecorded = false;
      let closing = false;
      const isHealthySession = (): boolean =>
        helloReceivedAtMs !== undefined &&
        this.#nowMs() - helloReceivedAtMs >= this.#healthyDwellMs;
      const cleanup = () => {
        if (this.#connectTimer !== undefined) clearTimeout(this.#connectTimer);
        this.#connectTimer = undefined;
        if (this.#pingTimer !== undefined) clearInterval(this.#pingTimer);
        this.#pingTimer = undefined;
        signal.removeEventListener("abort", onAbort);
        offAirgap();
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        if (this.#ws === ws) this.#ws = undefined;
        if (this.#connectionClose === onAbort)
          this.#connectionClose = undefined;
      };
      const finish = (
        result: "aborted" | "closed" | "disconnected" | SlackPermanentError,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#options.onDisconnected?.();
        resolve(result);
      };
      const closeSocket = (state: "cancelled" | "complete") => {
        if (closeRecorded) return;
        closeRecorded = true;
        closing = true;
        try {
          ws.close(1000, "shutdown");
        } catch {
          /* already closed */
        }
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_close",
          targetUrlOrHost: host,
          state,
        });
      };
      const onAbort = () => {
        closeSocket("cancelled");
        finish("aborted");
      };
      this.#connectionClose = onAbort;
      const offAirgap = onNodeAirgapChange((enabled) => {
        if (enabled) {
          recordNodeAirgapBlocked("channel", "socket", host);
          onAbort();
        }
      });
      const send = (value: Record<string, unknown>): boolean => {
        if (
          settled ||
          signal.aborted ||
          isNodeAirgapBlockingOutbound() ||
          ws.readyState !== WS_OPEN
        )
          return false;
        const serialized = JSON.stringify(value);
        try {
          ws.send(serialized);
          recordNodeNetworkActivity({
            source: "channel",
            kind: "socket_send",
            targetUrlOrHost: host,
            sent: textEncoder.encode(serialized).byteLength,
            state: "complete",
          });
          return true;
        } catch {
          recordNodeNetworkActivity({
            source: "channel",
            kind: "socket_send",
            targetUrlOrHost: host,
            sent: 0,
            state: "failed",
          });
          return false;
        }
      };
      this.#connectTimer = setTimeout(() => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_error",
          targetUrlOrHost: host,
          state: "failed",
        });
        closeSocket("cancelled");
        finish("closed");
      }, this.#options.connectTimeoutMs ?? SLACK_WS_CONNECT_TIMEOUT_MS);
      this.#connectTimer.unref?.();
      ws.onopen = () => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_open",
          targetUrlOrHost: host,
          state: "complete",
        });
        if (this.#connectTimer !== undefined) clearTimeout(this.#connectTimer);
        this.#connectTimer = undefined;
        this.#options.onConnected?.();
        const pingEvery = this.#options.pingIntervalMs ?? 30_000;
        this.#pingTimer = setInterval(() => {
          send({ type: "ping" });
        }, pingEvery);
        this.#pingTimer.unref?.();
      };
      ws.onmessage = (event) => {
        const decoded = decodeMessage(event.data);
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_receive",
          targetUrlOrHost: host,
          received: decoded.bytes,
          state: "complete",
        });
        if (!decoded.text) return;
        let envelope: SlackEnvelope;
        try {
          envelope = JSON.parse(decoded.text) as SlackEnvelope;
        } catch {
          return;
        }
        if (envelope.type === "disconnect") {
          const payload =
            envelope.payload && typeof envelope.payload === "object"
              ? (envelope.payload as Record<string, unknown>)
              : {};
          const reason =
            typeof (envelope as unknown as Record<string, unknown>).reason ===
            "string"
              ? ((envelope as unknown as Record<string, unknown>)
                  .reason as string)
              : typeof payload.reason === "string"
                ? payload.reason
                : undefined;
          const permanent = permanentForDisconnect(reason, undefined);
          closeSocket(permanent ? "complete" : "cancelled");
          finish(permanent ?? (isHealthySession() ? "disconnected" : "closed"));
          return;
        }
        if (envelope.type === "hello") {
          if (helloReceivedAtMs === undefined) {
            helloReceivedAtMs = this.#nowMs();
          }
          this.#options.onEnvelope(envelope);
          return;
        }
        if (envelope.envelope_id) send({ envelope_id: envelope.envelope_id });
        this.#options.onEnvelope(envelope);
      };
      ws.onerror = () => {
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_error",
          targetUrlOrHost: host,
          state: "failed",
        });
      };
      ws.onclose = (event) => {
        if (closing) return;
        const permanent = permanentForDisconnect(undefined, event.reason);
        recordNodeNetworkActivity({
          source: "channel",
          kind: "socket_natural_close",
          targetUrlOrHost: host,
          state: "complete",
        });
        finish(permanent ?? (isHealthySession() ? "disconnected" : "closed"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
