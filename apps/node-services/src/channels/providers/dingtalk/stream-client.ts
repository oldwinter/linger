import type { JsonLogger } from "@linger/service-kit/node";
import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import {
  assertSafeDingTalkStreamUrl,
  DINGTALK_STREAM_HOST,
  DINGTALK_WS_CONNECT_TIMEOUT_MS,
  DINGTALK_WS_RECONNECT_BASE_MS,
  DINGTALK_WS_RECONNECT_MAX_MS,
  DingTalkPermanentError,
  parseDingTalkStreamFrame,
  type DingTalkStreamFrame,
} from "./protocol.js";
import { fetchDingTalkStreamEndpoint } from "./rest.js";

const WS_OPEN = 1;
const DINGTALK_WS_HEALTHY_DWELL_MS = 5_000;
const encoder = new TextEncoder();

function unrefSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DingTalkWebSocketLike {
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
export type DingTalkWebSocketFactory = (url: string) => DingTalkWebSocketLike;
export interface DingTalkStreamClientOptions {
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: DingTalkWebSocketFactory;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly nowMs?: () => number;
  readonly healthyDwellMs?: number;
  readonly baseOriginOverride?: string;
  readonly connectTimeoutMs?: number;
  readonly onConnected?: () => void;
  readonly onAccessToken?: (accessToken: string, expiresAtMs: number) => void;
  readonly onDisconnected?: () => void;
  readonly onFrame: (frame: DingTalkStreamFrame) => void;
  readonly onFatalError: (error: DingTalkPermanentError) => Promise<void>;
}

function defaultWebSocketFactory(url: string): DingTalkWebSocketLike {
  return new globalThis.WebSocket(url) as unknown as DingTalkWebSocketLike;
}
function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const handler = () => {
      signal.removeEventListener("abort", handler);
      resolve();
    };
    signal.addEventListener("abort", handler, { once: true });
  });
}
function backoff(failure: number, random: () => number): number {
  const cap = Math.min(
    DINGTALK_WS_RECONNECT_MAX_MS,
    DINGTALK_WS_RECONNECT_BASE_MS * 2 ** Math.min(8, failure),
  );
  return Math.floor(cap * (0.75 + Math.max(0, Math.min(1, random())) * 0.5));
}
function permanentForDisconnect(
  code: string | undefined,
  reason: string | undefined,
): DingTalkPermanentError | undefined {
  const value = `${code ?? ""} ${reason ?? ""}`.toLowerCase();
  if (
    /(unauthorized|invalid.?credential|permission|forbidden|disabled|not.?enabled|auth)/u.test(
      value,
    )
  )
    return new DingTalkPermanentError(
      "DINGTALK_STREAM_AUTH_REJECTED",
      "DingTalk permanently rejected the Stream connection. Check app permissions and Stream mode.",
    );
  return undefined;
}

/** Owns one DingTalk Stream socket and reconnects only transient failures. */
export class DingTalkStreamClient {
  readonly #options: DingTalkStreamClientOptions;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: DingTalkWebSocketFactory;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #randomImpl: () => number;
  readonly #nowMs: (() => number) | undefined;
  readonly #healthyDwellMs: number;
  #ws: DingTalkWebSocketLike | undefined;
  #connectionClose: (() => void) | undefined;
  #stopRun: (() => void) | undefined;
  #connectTimer: ReturnType<typeof setTimeout> | undefined;
  #healthyDwellTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(options: DingTalkStreamClientOptions) {
    this.#options = options;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#sleepImpl = options.sleepImpl ?? unrefSleep;
    this.#randomImpl = options.randomImpl ?? Math.random;
    this.#nowMs = options.nowMs;
    this.#healthyDwellMs = Math.max(
      0,
      Number.isFinite(options.healthyDwellMs)
        ? (options.healthyDwellMs ?? DINGTALK_WS_HEALTHY_DWELL_MS)
        : DINGTALK_WS_HEALTHY_DWELL_MS,
    );
  }
  #clearConnectTimer(): void {
    if (this.#connectTimer !== undefined) {
      clearTimeout(this.#connectTimer);
      this.#connectTimer = undefined;
    }
  }
  #clearHealthyDwellTimer(): void {
    if (this.#healthyDwellTimer !== undefined) {
      clearTimeout(this.#healthyDwellTimer);
      this.#healthyDwellTimer = undefined;
    }
  }
  close(): void {
    this.#clearConnectTimer();
    this.#clearHealthyDwellTimer();
    const stopRun = this.#stopRun;
    this.#stopRun = undefined;
    if (stopRun) stopRun();
    const close = this.#connectionClose;
    if (close) {
      close();
      return;
    }
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) {
      try {
        ws.close(1000, "shutdown");
      } catch {
        /* closed */
      }
      recordNodeNetworkActivity({
        source: "channel",
        kind: "stream_close",
        targetUrlOrHost: DINGTALK_STREAM_HOST,
        state: "cancelled",
      });
    }
  }
  async start(signal: AbortSignal): Promise<void> {
    const runController = new AbortController();
    const runSignal = AbortSignal.any([signal, runController.signal]);
    const stopRun = (): void => {
      if (!runController.signal.aborted) runController.abort();
    };
    this.#stopRun = stopRun;
    let failures = 0;
    try {
      while (!runSignal.aborted && !isNodeAirgapBlockingOutbound()) {
        let endpoint: string;
        let ticket: string;
        try {
          const result = await fetchDingTalkStreamEndpoint({
            clientId: this.#options.clientId,
            clientSecret: this.#options.clientSecret,
            fetchImpl: this.#fetchImpl,
            signal: runSignal,
            baseOriginOverride: this.#options.baseOriginOverride,
          });
          this.#options.onAccessToken?.(
            result.accessToken,
            result.accessTokenExpiresAtMs,
          );
          endpoint = assertSafeDingTalkStreamUrl(result.endpoint);
          ticket = result.ticket;
        } catch (error) {
          if (runSignal.aborted || isNodeAirgapBlockingOutbound()) return;
          if (error instanceof DingTalkPermanentError) {
            await this.#options.onFatalError(error);
            await waitForAbort(runSignal);
            return;
          }
          failures += 1;
          await this.#sleepImpl(
            backoff(failures, this.#randomImpl),
            runSignal,
          ).catch(() => undefined);
          continue;
        }
        const result = await this.#connect(endpoint, ticket, runSignal);
        if (result === "aborted") return;
        if (result instanceof DingTalkPermanentError) {
          await this.#options.onFatalError(result);
          await waitForAbort(runSignal);
          return;
        }
        if (result === "disconnected") {
          failures = 0;
        } else {
          failures += 1;
        }
        await this.#sleepImpl(
          backoff(failures, this.#randomImpl),
          runSignal,
        ).catch(() => undefined);
      }
    } finally {
      if (this.#stopRun === stopRun) this.#stopRun = undefined;
      this.#clearConnectTimer();
      this.#clearHealthyDwellTimer();
    }
  }
  async #connect(
    endpoint: string,
    ticket: string,
    signal: AbortSignal,
  ): Promise<"aborted" | "closed" | "disconnected" | DingTalkPermanentError> {
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "stream", DINGTALK_STREAM_HOST);
      return "aborted";
    }
    let url: string;
    try {
      const parsed = new URL(endpoint);
      parsed.searchParams.set("ticket", ticket);
      url = assertSafeDingTalkStreamUrl(parsed.toString());
    } catch {
      return new DingTalkPermanentError(
        "DINGTALK_STREAM_URL_UNTRUSTED",
        "DingTalk returned an invalid Stream endpoint.",
      );
    }
    let ws: DingTalkWebSocketLike;
    try {
      ws = this.#wsFactory(url);
    } catch {
      recordNodeNetworkActivity({
        source: "channel",
        kind: "stream_error",
        targetUrlOrHost: DINGTALK_STREAM_HOST,
        state: "failed",
      });
      return "closed";
    }
    this.#ws = ws;
    const host = DINGTALK_STREAM_HOST;
    recordNodeNetworkActivity({
      source: "channel",
      kind: "stream_connect",
      targetUrlOrHost: host,
      state: "active",
    });
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let healthy = false;
      let openedAtMs: number | undefined;
      let erroredBeforeHealthy = false;
      let closeRecorded = false;
      let closing = false;
      const isHealthySession = (): boolean =>
        healthy ||
        (!erroredBeforeHealthy &&
          this.#nowMs !== undefined &&
          openedAtMs !== undefined &&
          this.#nowMs() - openedAtMs >= this.#healthyDwellMs);
      const cleanup = () => {
        this.#clearConnectTimer();
        this.#clearHealthyDwellTimer();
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
        result: "aborted" | "closed" | "disconnected" | DingTalkPermanentError,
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
          /* closed */
        }
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_close",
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
          recordNodeAirgapBlocked("channel", "stream", host);
          onAbort();
        }
      });
      const sendAck = (frame: DingTalkStreamFrame) => {
        if (settled || signal.aborted || ws.readyState !== WS_OPEN) return;
        const value = {
          code: 200,
          messageId: frame.messageId ?? frame.eventId,
        };
        const serialized = JSON.stringify(value);
        try {
          ws.send(serialized);
          recordNodeNetworkActivity({
            source: "channel",
            kind: "stream_ack",
            targetUrlOrHost: host,
            sent: encoder.encode(serialized).byteLength,
            state: "complete",
          });
        } catch {
          recordNodeNetworkActivity({
            source: "channel",
            kind: "stream_ack",
            targetUrlOrHost: host,
            state: "failed",
          });
        }
      };
      this.#connectTimer = setTimeout(() => {
        this.#connectTimer = undefined;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_error",
          targetUrlOrHost: host,
          state: "failed",
        });
        closeSocket("cancelled");
        finish("closed");
      }, this.#options.connectTimeoutMs ?? DINGTALK_WS_CONNECT_TIMEOUT_MS);
      this.#connectTimer.unref?.();
      ws.onopen = () => {
        this.#clearConnectTimer();
        if (!opened) {
          opened = true;
          openedAtMs = this.#nowMs?.();
          if (!erroredBeforeHealthy) {
            if (this.#healthyDwellMs === 0) {
              healthy = true;
            } else {
              this.#clearHealthyDwellTimer();
              this.#healthyDwellTimer = setTimeout(() => {
                this.#healthyDwellTimer = undefined;
                if (
                  !settled &&
                  !closing &&
                  !signal.aborted &&
                  !erroredBeforeHealthy
                ) {
                  healthy = true;
                }
              }, this.#healthyDwellMs);
              this.#healthyDwellTimer.unref?.();
            }
          }
        }
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_open",
          targetUrlOrHost: host,
          state: "complete",
        });
        this.#options.onConnected?.();
      };
      ws.onmessage = (event) => {
        const bytes =
          typeof event.data === "string"
            ? encoder.encode(event.data).byteLength
            : event.data instanceof ArrayBuffer
              ? event.data.byteLength
              : ArrayBuffer.isView(event.data)
                ? event.data.byteLength
                : 0;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_receive",
          targetUrlOrHost: host,
          received: bytes,
          state: "complete",
        });
        const frame = parseDingTalkStreamFrame(event.data);
        if (!frame) return;
        if (
          frame.type === "SYSTEM" &&
          String(frame.topic).toLowerCase() === "ping"
        ) {
          sendAck(frame);
          return;
        }
        sendAck(frame);
        if (
          frame.type === "SYSTEM" &&
          String(frame.topic).toLowerCase() === "disconnect"
        ) {
          const reason =
            typeof frame.data === "string"
              ? frame.data
              : JSON.stringify(frame.data ?? "");
          const permanent = permanentForDisconnect(undefined, reason);
          const wasHealthy = isHealthySession();
          closeSocket(permanent ? "complete" : "cancelled");
          finish(permanent ?? (wasHealthy ? "disconnected" : "closed"));
          return;
        }
        this.#options.onFrame(frame);
      };
      ws.onerror = () => {
        if (!healthy) {
          erroredBeforeHealthy = true;
          this.#clearHealthyDwellTimer();
        }
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_error",
          targetUrlOrHost: host,
          state: "failed",
        });
      };
      ws.onclose = (event) => {
        if (closing) return;
        const permanent = permanentForDisconnect(
          String(event.code ?? ""),
          event.reason,
        );
        recordNodeNetworkActivity({
          source: "channel",
          kind: "stream_natural_close",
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
