import { AirgapBlockedError } from "@linger/service-kit/airgap";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import {
  assertSafeSelfHostedTarget,
  assertSafeSelfHostedWsUrl,
  type SelfHostedLookup,
} from "../selfhosted-url.js";
import {
  MattermostPermanentError,
  redactMattermostToken,
  type MattermostWebSocketEvent,
} from "./protocol.js";

interface MattermostWebSocketEventLike {
  readonly data?: unknown;
}
export interface MattermostWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: MattermostWebSocketEventLike) => void,
  ): void;
  removeEventListener?(
    type: "open" | "message" | "close" | "error",
    listener: (event: MattermostWebSocketEventLike) => void,
  ): void;
}
export type MattermostWebSocketFactory = (
  url: string,
) => MattermostWebSocketLike;
export interface MattermostWebSocketClientOptions {
  readonly serverUrl: string;
  readonly accessToken: string;
  readonly allowPrivateNetwork?: boolean;
  readonly lookupImpl?: SelfHostedLookup;
  readonly factory?: MattermostWebSocketFactory;
  readonly signal?: AbortSignal;
  readonly connectTimeoutMs?: number;
  readonly onEvent: (event: MattermostWebSocketEvent) => void;
  readonly onFatalError?: (errorCode: string) => void;
}

/** Mattermost WebSocket v4 client. The access token is sent only in the
 * authentication_challenge frame and never appears in the URL query string. */
export class MattermostWebSocketClient {
  #socket: MattermostWebSocketLike | undefined;
  #offAirgap: (() => void) | undefined;
  #offAbort: (() => void) | undefined;
  #cleanupConnection: (() => void) | undefined;
  #rejectConnection: (() => void) | undefined;
  #resolveClosed: (() => void) | undefined;
  #closedPromise: Promise<void> = Promise.resolve();
  #recordActiveClose: ((state: "failed" | "cancelled") => void) | undefined;
  #socketClosed = false;
  #closeRequested = false;
  #closeReason: "failed" | "cancelled" | undefined;
  readonly #options: MattermostWebSocketClientOptions;
  constructor(options: MattermostWebSocketClientOptions) {
    this.#options = options;
  }
  /** Resolves when the currently open WebSocket closes or is aborted. */
  waitUntilClosed(): Promise<void> {
    return this.#closedPromise;
  }
  #detachExternalListeners(): void {
    const offAirgap = this.#offAirgap;
    this.#offAirgap = undefined;
    offAirgap?.();
    const offAbort = this.#offAbort;
    this.#offAbort = undefined;
    offAbort?.();
  }
  async connect(): Promise<void> {
    this.#closeRequested = false;
    this.#closeReason = undefined;
    const checkedServerUrl = await assertSafeSelfHostedTarget(
      this.#options.serverUrl,
      this.#options.allowPrivateNetwork,
      this.#options.lookupImpl,
    );
    const url = assertSafeSelfHostedWsUrl(
      checkedServerUrl,
      this.#options.allowPrivateNetwork,
    );
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "sync", url);
      throw new AirgapBlockedError("Air-Gapped Mode is active.");
    }
    if (this.#options.signal?.aborted) {
      throw new Error("Mattermost WebSocket aborted");
    }
    if (this.#closeRequested) {
      throw new Error("Mattermost WebSocket closed");
    }
    const factory =
      this.#options.factory ?? ((value: string) => new WebSocket(value));
    const socket = factory(url);
    this.#socket = socket;
    this.#socketClosed = false;
    this.#closedPromise = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
    const resolveClosedOnce = () => {
      const done = this.#resolveClosed;
      this.#resolveClosed = undefined;
      done?.();
    };
    let airgapTriggered = false;
    try {
      // Abort, airgap activation, or close() can run synchronously during
      // factory(url), onNodeAirgapChange, or AbortSignal listener setup.
      if (isNodeAirgapBlockingOutbound()) {
        recordNodeAirgapBlocked("channel", "sync", url);
        throw new AirgapBlockedError("Air-Gapped Mode is active.");
      }
      if (this.#options.signal?.aborted) {
        throw new Error("Mattermost WebSocket aborted");
      }
      if (this.#closeRequested) {
        throw new Error("Mattermost WebSocket closed");
      }
      this.#offAirgap = onNodeAirgapChange((enabled) => {
        if (enabled) {
          airgapTriggered = true;
          recordNodeAirgapBlocked("channel", "sync", url);
          this.close();
        }
      });
      if (airgapTriggered || isNodeAirgapBlockingOutbound()) {
        if (!airgapTriggered) {
          recordNodeAirgapBlocked("channel", "sync", url);
        }
        throw new AirgapBlockedError("Air-Gapped Mode is active.");
      }
      if (this.#options.signal?.aborted) {
        throw new Error("Mattermost WebSocket aborted");
      }
      if (this.#closeRequested || this.#socketClosed) {
        throw new Error("Mattermost WebSocket closed");
      }
      if (this.#options.signal) {
        const onSignalAbort = () => this.close();
        this.#options.signal.addEventListener("abort", onSignalAbort, {
          once: true,
        });
        this.#offAbort = () => {
          this.#options.signal?.removeEventListener("abort", onSignalAbort);
        };
        if (this.#options.signal.aborted) {
          throw new Error("Mattermost WebSocket aborted");
        }
        if (this.#closeRequested || this.#socketClosed) {
          throw new Error("Mattermost WebSocket closed");
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }
    const parsedUrl = new URL(url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let closedRecorded = false;
      const timer = setTimeout(
        () => {
          finish(new Error("Mattermost WebSocket handshake timed out"));
        },
        Math.max(10, this.#options.connectTimeoutMs ?? 15_000),
      );
      timer.unref?.();
      const recordClosed = (state: "failed" | "cancelled") => {
        if (closedRecorded) return;
        closedRecorded = true;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: `${parsedUrl.hostname}${parsedUrl.pathname}`,
          boundary: "internet",
          sent: 0,
          received: 0,
          state,
        });
      };
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener?.("open", onOpen);
        socket.removeEventListener?.("message", onMessage);
        socket.removeEventListener?.("close", onClose);
        socket.removeEventListener?.("error", onError);
        if (this.#cleanupConnection === cleanup)
          this.#cleanupConnection = undefined;
      };
      const closeSocketOnce = (
        state: "failed" | "cancelled" = this.#closeReason ?? "failed",
      ) => {
        if (this.#socketClosed) {
          cleanup();
          this.#detachExternalListeners();
          resolveClosedOnce();
          return;
        }
        this.#socketClosed = true;
        if (this.#socket === socket) this.#socket = undefined;
        const recordActiveClose = this.#recordActiveClose;
        this.#recordActiveClose = undefined;
        recordActiveClose?.(state);
        cleanup();
        this.#detachExternalListeners();
        try {
          socket.close(1000, "LingerX stopped");
        } catch {
          /* best effort */
        }
        resolveClosedOnce();
      };
      const finish = (
        error?: Error,
        state: "failed" | "cancelled" = this.#closeReason ?? "failed",
      ) => {
        if (settled) return;
        settled = true;
        this.#rejectConnection = undefined;
        cleanup();
        if (error) {
          closeSocketOnce(state);
          reject(error);
        } else resolve();
      };
      const finishAuthOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeEventListener?.("open", onOpen);
        this.#rejectConnection = undefined;
        resolve();
      };
      this.#recordActiveClose = (state) => recordClosed(state);
      const onOpen = () => {
        if (this.#socketClosed) return;
        try {
          socket.send(
            JSON.stringify({
              seq: 1,
              action: "authentication_challenge",
              data: { token: this.#options.accessToken },
            }),
          );
        } catch (error) {
          finish(
            new Error(
              redactMattermostToken(
                error instanceof Error
                  ? error.message
                  : "Mattermost WebSocket authentication send failed",
                this.#options.accessToken,
              ),
            ),
          );
          return;
        }
        if (this.#socketClosed) return;
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: parsedUrl.hostname,
          boundary: "internet",
          state: "active",
        });
      };
      const onMessage = (event: MattermostWebSocketEventLike) => {
        if (this.#socketClosed) return;
        const raw = typeof event.data === "string" ? event.data : "";
        let parsed: Record<string, unknown>;
        try {
          const value = JSON.parse(raw) as unknown;
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            throw new Error("invalid frame");
          }
          parsed = value as Record<string, unknown>;
        } catch {
          this.#options.onFatalError?.("MATTERMOST_WS_INVALID_FRAME");
          return;
        }
        if (!settled) {
          if (parsed.seq_reply === 1) {
            const status =
              typeof parsed.status === "string"
                ? parsed.status.toUpperCase()
                : "";
            if (status === "OK") {
              finishAuthOk();
            } else {
              finish(
                new MattermostPermanentError(
                  "MATTERMOST_AUTH_EXPIRED",
                  "Mattermost rejected WebSocket authentication.",
                ),
              );
            }
            return;
          }
          if (parsed.event === "hello") {
            finishAuthOk();
            this.#options.onEvent(parsed);
            return;
          }
          return;
        }
        this.#options.onEvent(parsed);
      };
      const onClose = () => {
        if (this.#socketClosed) return;
        if (settled) {
          closeSocketOnce();
          return;
        }
        finish(new Error("Mattermost WebSocket closed"));
      };
      const onError = () => {
        if (this.#socketClosed) return;
        this.#options.onFatalError?.("MATTERMOST_WS_ERROR");
        if (settled) {
          closeSocketOnce();
          return;
        }
        finish(
          new Error(
            redactMattermostToken(
              "Mattermost WebSocket connection failed",
              this.#options.accessToken,
            ),
          ),
        );
      };
      this.#cleanupConnection = cleanup;
      this.#rejectConnection = () =>
        finish(
          airgapTriggered
            ? new AirgapBlockedError("Air-Gapped Mode is active.")
            : new Error(
                this.#options.signal?.aborted
                  ? "Mattermost WebSocket aborted"
                  : "Mattermost WebSocket closed",
              ),
        );
      try {
        if (!this.#socketClosed) socket.addEventListener("open", onOpen);
        if (!this.#socketClosed) socket.addEventListener("message", onMessage);
        if (!this.#socketClosed) socket.addEventListener("close", onClose);
        if (!this.#socketClosed) socket.addEventListener("error", onError);
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("Mattermost WebSocket listener registration failed"),
        );
        return;
      }
      if (this.#socketClosed) {
        cleanup();
      }
    });
  }
  close(): void {
    this.#closeRequested = true;
    this.#closeReason = "cancelled";
    const rejectConnection = this.#rejectConnection;
    this.#rejectConnection = undefined;
    rejectConnection?.();
    const cleanupConnection = this.#cleanupConnection;
    this.#cleanupConnection = undefined;
    cleanupConnection?.();
    this.#detachExternalListeners();
    if (this.#socket && !this.#socketClosed) {
      this.#socketClosed = true;
      const socket = this.#socket;
      this.#socket = undefined;
      const recordActiveClose = this.#recordActiveClose;
      this.#recordActiveClose = undefined;
      recordActiveClose?.("cancelled");
      try {
        socket.close(1000, "LingerX stopped");
      } catch {
        /* best effort */
      }
    }
    const done = this.#resolveClosed;
    this.#resolveClosed = undefined;
    done?.();
  }
}
