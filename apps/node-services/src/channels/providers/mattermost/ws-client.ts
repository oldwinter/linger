import { AirgapBlockedError } from "@linger/service-kit/airgap";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import { assertSafeSelfHostedWsUrl } from "../selfhosted-url.js";
import {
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
  readonly factory?: MattermostWebSocketFactory;
  readonly signal?: AbortSignal;
  readonly onEvent: (event: MattermostWebSocketEvent) => void;
  readonly onFatalError?: (errorCode: string) => void;
}

/** Mattermost WebSocket v4 client. The access token is sent only in the
 * authentication_challenge frame and never appears in the URL query string. */
export class MattermostWebSocketClient {
  #socket: MattermostWebSocketLike | undefined;
  #offAirgap: (() => void) | undefined;
  readonly #options: MattermostWebSocketClientOptions;
  constructor(options: MattermostWebSocketClientOptions) {
    this.#options = options;
  }
  async connect(): Promise<void> {
    const url = assertSafeSelfHostedWsUrl(
      this.#options.serverUrl,
      this.#options.allowPrivateNetwork,
    );
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "sync", url);
      throw new AirgapBlockedError("Air-Gapped Mode is active.");
    }
    const factory =
      this.#options.factory ?? ((value: string) => new WebSocket(value));
    const socket = factory(url);
    this.#socket = socket;
    this.#offAirgap = onNodeAirgapChange((enabled) => {
      if (enabled) {
        recordNodeAirgapBlocked("channel", "sync", url);
        this.close();
      }
    });
    if (this.#options.signal)
      this.#options.signal.addEventListener("abort", () => this.close(), {
        once: true,
      });
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        socket.send(
          JSON.stringify({
            action: "authentication_challenge",
            data: { token: this.#options.accessToken },
          }),
        );
        recordNodeNetworkActivity({
          source: "channel",
          kind: "sync",
          targetUrlOrHost: new URL(url).hostname,
          boundary: "internet",
          state: "active",
        });
        resolve();
      };
      const onMessage = (event: MattermostWebSocketEventLike) => {
        const raw = typeof event.data === "string" ? event.data : "";
        try {
          this.#options.onEvent(JSON.parse(raw) as MattermostWebSocketEvent);
        } catch {
          this.#options.onFatalError?.("MATTERMOST_WS_INVALID_FRAME");
        }
      };
      const onClose = () => {
        this.#offAirgap?.();
        this.#offAirgap = undefined;
        reject(new Error("Mattermost WebSocket closed"));
      };
      const onError = () => {
        this.#options.onFatalError?.("MATTERMOST_WS_ERROR");
        reject(
          new Error(
            redactMattermostToken(
              "Mattermost WebSocket connection failed",
              this.#options.accessToken,
            ),
          ),
        );
      };
      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onClose);
      socket.addEventListener("error", onError);
    });
  }
  close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#offAirgap?.();
    this.#offAirgap = undefined;
    if (socket) socket.close(1000, "LingerX stopped");
  }
}
