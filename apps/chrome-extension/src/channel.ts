const OPEN_TIMEOUT_MS = 5_000;
const MAX_RELAY_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_CLOSE_REASON_BYTES = 123;
const MAX_METHOD_LENGTH = 128;

interface RelayCommandMessage {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

const utf8Encoder = new TextEncoder();

function truncateCloseReason(reason?: string): string | undefined {
  if (!reason) return undefined;
  if (utf8Encoder.encode(reason).byteLength <= MAX_CLOSE_REASON_BYTES) {
    return reason;
  }
  let out = "";
  let bytes = 0;
  for (const ch of reason) {
    const size = utf8Encoder.encode(ch).byteLength;
    if (bytes + size > MAX_CLOSE_REASON_BYTES) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export interface RelayChannel {
  readonly closed: boolean;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;
  sendEvent(method: string, params: unknown[]): void;
  close(reason?: string): void;
}

/**
 * JSON-RPC WebSocket transport between the extension service worker and one
 * Playwright MCP CDPRelayServer instance on 127.0.0.1.
 */
export class WebSocketChannel implements RelayChannel {
  readonly #ws: WebSocket;
  #closed = false;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  static async open(url: string): Promise<WebSocketChannel> {
    const ws = new WebSocket(url);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket error"));
        ws.onclose = () => reject(new Error("WebSocket closed before open"));
        timer = setTimeout(
          () => reject(new Error("Connection timeout")),
          OPEN_TIMEOUT_MS,
        );
      });
      if (ws.readyState >= WebSocket.CLOSING) {
        throw new Error("WebSocket closed before open");
      }
    } catch (error) {
      ws.onopen = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors on failed handshakes.
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to connect to MCP relay: ${message}`, {
        cause: error,
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      ws.onopen = null;
      ws.onerror = null;
      ws.onclose = null;
    }
    return new WebSocketChannel(ws);
  }

  constructor(ws: WebSocket) {
    this.#ws = ws;
    if (ws.readyState >= WebSocket.CLOSING) {
      this.#didClose();
      return;
    }
    this.#ws.onmessage = (event) => {
      if (typeof event.data !== "string") {
        this.close("Unsupported binary relay frame");
        return;
      }
      void this.#onMessage(event.data);
    };
    this.#ws.onclose = () => this.#didClose();
    this.#ws.onerror = () => {};
  }

  get closed(): boolean {
    return this.#closed;
  }

  sendEvent(method: string, params: unknown[]): void {
    this.#send({ method, params });
  }

  close(reason?: string): void {
    if (
      this.#ws.readyState === WebSocket.OPEN ||
      this.#ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        this.#ws.close(1000, truncateCloseReason(reason));
      } catch {
        // Proceed with local teardown even if the socket refuses close().
      }
    }
    this.#didClose();
  }

  async #onMessage(data: string): Promise<void> {
    if (this.#closed) return;
    if (
      data.length > MAX_RELAY_MESSAGE_BYTES ||
      (data.length > MAX_RELAY_MESSAGE_BYTES / 3 &&
        utf8Encoder.encode(data).byteLength > MAX_RELAY_MESSAGE_BYTES)
    ) {
      this.close("Relay message exceeds maximum size");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.close(`Error parsing message: ${detail}`);
      return;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      this.close("Malformed relay message: expected JSON object");
      return;
    }
    const message = parsed as RelayCommandMessage;
    if (
      typeof message.method !== "string" ||
      message.method.length === 0 ||
      message.method.length > MAX_METHOD_LENGTH
    ) {
      this.close("Malformed relay message: invalid method");
      return;
    }
    if (
      message.id !== undefined &&
      (typeof message.id !== "number" || !Number.isFinite(message.id))
    ) {
      this.close("Malformed relay message: invalid id");
      return;
    }
    if (message.params !== undefined && !Array.isArray(message.params)) {
      this.close("Malformed relay message: params must be an array");
      return;
    }
    try {
      const handler = this.onCommand;
      if (!handler) {
        throw new Error("Session command handler is not attached");
      }
      const result = await handler(message.method, message.params ?? []);
      if (message.id !== undefined) {
        this.#send({ id: message.id, result: result ?? {} });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (message.id !== undefined) {
        this.#send({ id: message.id, error: detail });
      }
    }
  }

  #send(payload: Record<string, unknown>): void {
    if (this.#ws.readyState === WebSocket.OPEN) {
      this.#ws.send(JSON.stringify(payload));
    }
  }

  #didClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ws.onmessage = null;
    this.#ws.onclose = null;
    this.#ws.onerror = null;
    this.onClose?.();
  }
}
