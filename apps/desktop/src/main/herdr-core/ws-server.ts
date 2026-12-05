import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_CONTINUATION_FRAGMENTS = 4096;
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const CLOSE_DESTROY_TIMEOUT_MS = 2_000;
const WS_KEY_PATTERN = /^[A-Za-z0-9+/]{22}==$/u;
const MAX_FRAME_HEADER_BYTES = 14;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export const WsOpcode = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export interface WebSocketHandlers {
  readonly onText?: (text: string) => void;
  readonly onBinary?: (data: Buffer) => void;
  readonly onClose?: (code: number, reason: string) => void;
  readonly onError?: (error: Error) => void;
}

export interface WebSocketServerConnection {
  sendText(text: string): boolean;
  sendBinary(data: Uint8Array): boolean;
  sendPong(payload?: Uint8Array): boolean;
  onDrain(listener: () => void): () => void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount: number;
  readonly closed: boolean;
}

export interface AcceptWebSocketOptions {
  readonly maxMessageBytes?: number;
  readonly maxBufferedBytes?: number;
}

/**
 * Validates RFC 6455 §7.4 close status codes permitted on the wire.
 * Rejects reserved / pseudo codes (0-999, 1004, 1005, 1006, 1015, 1016-2999, >=5000).
 */
export function isValidWireCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code >= 3000 && code <= 4999) return true;
  return (
    code === 1000 ||
    code === 1001 ||
    code === 1002 ||
    code === 1003 ||
    code === 1007 ||
    code === 1008 ||
    code === 1009 ||
    code === 1010 ||
    code === 1011 ||
    code === 1012 ||
    code === 1013 ||
    code === 1014
  );
}

function hasUpgradeConnectionToken(
  header: string | string[] | undefined,
): boolean {
  if (header === undefined) return false;
  const entries = Array.isArray(header) ? header : [header];
  for (const entry of entries) {
    for (const part of entry.split(",")) {
      if (part.trim().toLowerCase() === "upgrade") {
        return true;
      }
    }
  }
  return false;
}

function isValidWebSocketKey(
  raw: string | string[] | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!WS_KEY_PATTERN.test(trimmed)) return null;
  if (Buffer.from(trimmed, "base64").byteLength !== 16) return null;
  return trimmed;
}

function decodeStrictUtf8(buf: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(buf);
  } catch {
    return null;
  }
}

function truncateUtf8Bytes(input: string, maxBytes: number): Buffer {
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

/**
 * O(N) chunk queue avoiding quadratic Buffer.concat copies and slab retention
 * leaks under slow-drip or pipelined WebSocket traffic.
 */
class ByteQueue {
  #chunks: Buffer[] = [];
  #headIndex = 0;
  #headOffset = 0;
  #byteLength = 0;

  get length(): number {
    return this.#byteLength;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#byteLength += chunk.length;
  }

  clear(): void {
    this.#chunks = [];
    this.#headIndex = 0;
    this.#headOffset = 0;
    this.#byteLength = 0;
  }

  peekByte(index: number): number {
    let remaining = index;
    let ci = this.#headIndex;
    let offset = this.#headOffset;
    while (ci < this.#chunks.length) {
      const chunk = this.#chunks[ci]!;
      const avail = chunk.length - offset;
      if (remaining < avail) {
        return chunk[offset + remaining]!;
      }
      remaining -= avail;
      ci += 1;
      offset = 0;
    }
    throw new RangeError("ByteQueue peek out of bounds");
  }

  peekRange(start: number, length: number): Buffer {
    const out = Buffer.allocUnsafe(length);
    if (length === 0) return out;
    let skip = start;
    let written = 0;
    let ci = this.#headIndex;
    let offset = this.#headOffset;
    while (ci < this.#chunks.length && written < length) {
      const chunk = this.#chunks[ci]!;
      const avail = chunk.length - offset;
      if (skip >= avail) {
        skip -= avail;
        ci += 1;
        offset = 0;
        continue;
      }
      const copyStart = offset + skip;
      skip = 0;
      const toCopy = Math.min(chunk.length - copyStart, length - written);
      chunk.copy(out, written, copyStart, copyStart + toCopy);
      written += toCopy;
      ci += 1;
      offset = 0;
    }
    return out;
  }

  consume(count: number): void {
    let remaining = count;
    this.#byteLength -= count;
    while (remaining > 0 && this.#headIndex < this.#chunks.length) {
      const chunk = this.#chunks[this.#headIndex]!;
      const avail = chunk.length - this.#headOffset;
      if (remaining < avail) {
        this.#headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        this.#headIndex += 1;
        this.#headOffset = 0;
      }
    }
    this.#compact();
  }

  consumeMaskedPayload(
    headerLen: number,
    mask: Buffer,
    payloadLen: number,
  ): Buffer {
    this.consume(headerLen);
    const payload = Buffer.allocUnsafe(payloadLen);
    if (payloadLen === 0) return payload;
    let written = 0;
    while (written < payloadLen && this.#headIndex < this.#chunks.length) {
      const chunk = this.#chunks[this.#headIndex]!;
      const avail = chunk.length - this.#headOffset;
      const toCopy = Math.min(avail, payloadLen - written);
      const base = this.#headOffset;
      for (let i = 0; i < toCopy; i += 1) {
        payload[written + i] = chunk[base + i]! ^ mask[(written + i) & 3]!;
      }
      written += toCopy;
      this.#byteLength -= toCopy;
      if (toCopy === avail) {
        this.#headIndex += 1;
        this.#headOffset = 0;
      } else {
        this.#headOffset += toCopy;
      }
    }
    this.#compact();
    return payload;
  }

  #compact(): void {
    if (this.#byteLength === 0) {
      this.clear();
    } else if (
      this.#headIndex > 64 &&
      this.#headIndex * 2 >= this.#chunks.length
    ) {
      this.#chunks = this.#chunks.slice(this.#headIndex);
      this.#headIndex = 0;
    }
  }
}

export function encodeServerWsFrame(
  opcode: number,
  payload: Uint8Array = Buffer.alloc(0),
): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen = 4;
  } else if (len > 0xffff) {
    headerLen = 10;
  }

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = len;
  } else if (len <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  if (len > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
      frame,
      headerLen,
    );
  }
  return frame;
}

/**
 * Completes an RFC 6455 WebSocket handshake on a Node HTTP upgrade socket
 * without requiring external WebSocket server dependencies.
 */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: WebSocketHandlers,
  options: AcceptWebSocketOptions = {},
): WebSocketServerConnection | null {
  const method = req.method?.toUpperCase();
  const upgrade = String(req.headers.upgrade ?? "")
    .trim()
    .toLowerCase();
  const version = req.headers["sec-websocket-version"];
  const trimmedKey = isValidWebSocketKey(req.headers["sec-websocket-key"]);
  if (
    (method !== undefined && method !== "GET") ||
    upgrade !== "websocket" ||
    !hasUpgradeConnectionToken(req.headers.connection) ||
    !trimmedKey ||
    version !== "13"
  ) {
    if (!socket.destroyed) {
      try {
        socket.end(
          "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      } catch {
        socket.destroy();
      }
    }
    return null;
  }

  const accept = createHash("sha1")
    .update(`${trimmedKey}${WS_GUID}`)
    .digest("base64");
  try {
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
  } catch {
    if (!socket.destroyed) socket.destroy();
    return null;
  }

  const maxMessageBytes = Math.max(
    1,
    options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
  );
  const maxBufferedBytes = Math.max(
    1024,
    options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
  );
  const maxInboundBufferBytes = maxMessageBytes + 64 * 1024;

  let closed = false;
  const incoming = new ByteQueue();
  let fragmentedOpcode: number | null = null;
  let fragmentChunks: Buffer[] = [];
  let fragmentCount = 0;
  let fragmentBytes = 0;
  let destroyTimer: NodeJS.Timeout | undefined;

  const clearBuffers = (): void => {
    incoming.clear();
    fragmentedOpcode = null;
    fragmentChunks = [];
    fragmentCount = 0;
    fragmentBytes = 0;
  };

  const clearDestroyTimer = (): void => {
    if (destroyTimer) {
      clearTimeout(destroyTimer);
      destroyTimer = undefined;
    }
  };

  const detachDataListener = (): void => {
    socket.off("data", onData);
  };

  const notifyClose = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    detachDataListener();
    clearBuffers();
    clearDestroyTimer();
    handlers.onClose?.(code, reason);
  };

  const terminateSlowConsumer = (): void => {
    if (closed) return;
    closed = true;
    detachDataListener();
    clearBuffers();
    clearDestroyTimer();
    if (!socket.destroyed) {
      socket.destroy();
    }
    handlers.onClose?.(1008, "Slow consumer");
  };

  const closeConnection = (code = 1000, reason = ""): void => {
    if (closed) return;
    closed = true;
    detachDataListener();
    clearBuffers();
    if (!socket.destroyed) {
      if (isValidWireCloseCode(code) && !socket.writableEnded) {
        const reasonBuf = truncateUtf8Bytes(reason, 123);
        const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        const closeFrame = encodeServerWsFrame(WsOpcode.CLOSE, payload);
        if (socket.writableLength + closeFrame.byteLength <= maxBufferedBytes) {
          try {
            socket.end(closeFrame);
          } catch {
            socket.destroy();
          }
        } else {
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
      if (!socket.destroyed) {
        destroyTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, CLOSE_DESTROY_TIMEOUT_MS);
        destroyTimer.unref();
      }
    }
    handlers.onClose?.(code, reason);
  };

  const failProtocol = (code: number, reason: string): void => {
    closeConnection(code, reason);
  };

  const writeFrame = (frame: Buffer): boolean => {
    if (closed || socket.destroyed || socket.writableEnded) return false;
    if (socket.writableLength + frame.byteLength > maxBufferedBytes) {
      terminateSlowConsumer();
      return false;
    }
    try {
      return socket.write(frame);
    } catch {
      closeConnection(1006, "Write failed");
      return false;
    }
  };

  const processBuffer = (): void => {
    while (!closed && incoming.length >= 2) {
      const first = incoming.peekByte(0);
      const second = incoming.peekByte(1);
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        failProtocol(1002, "Unsupported RSV bits");
        return;
      }

      if (!masked) {
        // RFC 6455 §5.1: client-to-server frames MUST be masked.
        failProtocol(1002, "Client frames must be masked");
        return;
      }

      // Fail fast on invalid / reserved opcodes and invalid control frames
      // before buffering or allocating any payload bytes.
      const isControl = opcode >= 0x8;
      if (isControl) {
        if (
          opcode !== WsOpcode.CLOSE &&
          opcode !== WsOpcode.PING &&
          opcode !== WsOpcode.PONG
        ) {
          failProtocol(1002, "Unsupported control opcode");
          return;
        }
        if (!fin || payloadLen > MAX_CONTROL_PAYLOAD_BYTES) {
          failProtocol(1002, "Invalid control frame");
          return;
        }
      } else if (opcode === WsOpcode.CONTINUATION) {
        if (fragmentedOpcode === null) {
          failProtocol(1002, "Unexpected continuation frame");
          return;
        }
      } else if (opcode === WsOpcode.TEXT || opcode === WsOpcode.BINARY) {
        if (fragmentedOpcode !== null) {
          failProtocol(1002, "Interleaved fragmented message");
          return;
        }
      } else {
        failProtocol(1002, "Unsupported opcode");
        return;
      }

      if (payloadLen === 126) {
        if (incoming.length < offset + 2) return;
        const lenBuf = incoming.peekRange(offset, 2);
        payloadLen = lenBuf.readUInt16BE(0);
        offset += 2;
      } else if (payloadLen === 127) {
        if (incoming.length < offset + 8) return;
        const lenBuf = incoming.peekRange(offset, 8);
        // RFC 6455 §5.2: the most significant bit of a 64-bit length MUST be 0.
        if ((lenBuf[0]! & 0x80) !== 0) {
          failProtocol(1002, "Invalid 64-bit payload length");
          return;
        }
        const bigLen = lenBuf.readBigUInt64BE(0);
        if (bigLen > BigInt(maxMessageBytes)) {
          failProtocol(1009, "Message too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > maxMessageBytes) {
        failProtocol(1009, "Message too large");
        return;
      }

      if (
        opcode === WsOpcode.CONTINUATION &&
        fragmentBytes + payloadLen > maxMessageBytes
      ) {
        failProtocol(1009, "Message too large");
        return;
      }

      const dataOffset = offset + 4;
      const frameTotal = dataOffset + payloadLen;
      if (incoming.length < frameTotal) return;

      const mask = incoming.peekRange(offset, 4);
      const payload = incoming.consumeMaskedPayload(
        dataOffset,
        mask,
        payloadLen,
      );

      if (isControl) {
        if (opcode === WsOpcode.PING) {
          writeFrame(encodeServerWsFrame(WsOpcode.PONG, payload));
          if (closed) return;
        } else if (opcode === WsOpcode.CLOSE) {
          if (payload.length === 1) {
            failProtocol(1002, "Invalid close frame payload");
            return;
          }
          let code = 1000;
          let reason = "";
          if (payload.length >= 2) {
            code = payload.readUInt16BE(0);
            if (!isValidWireCloseCode(code)) {
              failProtocol(1002, "Invalid close status code");
              return;
            }
            if (payload.length > 2) {
              const decodedReason = decodeStrictUtf8(payload.subarray(2));
              if (decodedReason === null) {
                failProtocol(1007, "Invalid UTF-8 in close reason");
                return;
              }
              reason = decodedReason;
            }
          }
          closeConnection(code, reason);
          return;
        }
        // PONG frames are accepted and ignored.
        continue;
      }

      if (opcode === WsOpcode.CONTINUATION) {
        fragmentCount += 1;
        if (fragmentCount > MAX_CONTINUATION_FRAGMENTS) {
          failProtocol(1009, "Too many continuation fragments");
          return;
        }
        fragmentBytes += payload.length;
        if (fragmentBytes > maxMessageBytes) {
          failProtocol(1009, "Message too large");
          return;
        }
        if (payload.length > 0) {
          fragmentChunks.push(payload);
        }
        if (fin) {
          const full =
            fragmentChunks.length === 1
              ? fragmentChunks[0]!
              : Buffer.concat(fragmentChunks, fragmentBytes);
          const finalOpcode = fragmentedOpcode;
          fragmentedOpcode = null;
          fragmentChunks = [];
          fragmentCount = 0;
          fragmentBytes = 0;
          if (finalOpcode === WsOpcode.TEXT) {
            const text = decodeStrictUtf8(full);
            if (text === null) {
              failProtocol(1007, "Invalid UTF-8 in text message");
              return;
            }
            handlers.onText?.(text);
          } else if (finalOpcode === WsOpcode.BINARY) {
            handlers.onBinary?.(full);
          }
        }
      } else if (opcode === WsOpcode.TEXT || opcode === WsOpcode.BINARY) {
        if (fin) {
          if (opcode === WsOpcode.TEXT) {
            const text = decodeStrictUtf8(payload);
            if (text === null) {
              failProtocol(1007, "Invalid UTF-8 in text message");
              return;
            }
            handlers.onText?.(text);
          } else {
            handlers.onBinary?.(payload);
          }
        } else {
          fragmentedOpcode = opcode;
          fragmentChunks = payload.length > 0 ? [payload] : [];
          fragmentCount = 1;
          fragmentBytes = payload.length;
        }
      }
    }

    if (!closed && incoming.length > maxInboundBufferBytes) {
      failProtocol(1009, "Inbound frame buffer exceeded");
    }
  };

  const onData = (chunk: Buffer): void => {
    if (closed) return;
    incoming.push(chunk);
    processBuffer();
  };

  socket.on("data", onData);
  socket.on("close", () => {
    clearDestroyTimer();
    notifyClose(1006, "Connection closed");
  });
  socket.on("error", (err) => {
    clearDestroyTimer();
    handlers.onError?.(err);
    notifyClose(1006, err.message);
  });

  if (head.length > 0) {
    if (head.length > maxInboundBufferBytes + MAX_FRAME_HEADER_BYTES) {
      queueMicrotask(() => failProtocol(1009, "Inbound frame buffer exceeded"));
    } else {
      incoming.push(Buffer.from(head));
      queueMicrotask(processBuffer);
    }
  }

  return {
    get closed() {
      return closed;
    },
    get bufferedAmount() {
      return socket.writableLength;
    },
    sendText(text: string): boolean {
      return writeFrame(
        encodeServerWsFrame(WsOpcode.TEXT, Buffer.from(text, "utf8")),
      );
    },
    sendBinary(data: Uint8Array): boolean {
      return writeFrame(encodeServerWsFrame(WsOpcode.BINARY, data));
    },
    sendPong(payload?: Uint8Array): boolean {
      const bounded =
        payload && payload.byteLength > MAX_CONTROL_PAYLOAD_BYTES
          ? payload.subarray(0, MAX_CONTROL_PAYLOAD_BYTES)
          : payload;
      return writeFrame(encodeServerWsFrame(WsOpcode.PONG, bounded));
    },
    onDrain(listener: () => void): () => void {
      socket.on("drain", listener);
      return () => {
        socket.off("drain", listener);
      };
    },
    close: closeConnection,
  };
}
