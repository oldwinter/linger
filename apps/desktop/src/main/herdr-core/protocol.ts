import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import net from "node:net";
import type { Duplex, Readable, Writable } from "node:stream";

import { isValidHerdrCoreSession } from "./detector.js";

export const FRAME_HEADER_BYTES = 9;
export const MAX_FRAME_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const RPC_CHANNEL = 0;
const MAX_HANDSHAKE_LINE_BYTES = 1 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const CHILD_KILL_GRACE_MS = 200;
const MAX_PENDING_RPCS = 128;

export const FrameKind = {
  DATA: 0,
  CREDIT: 1,
  CLOSE: 2,
  RESIZE: 3,
  FOCUS: 4,
  FACTS: 5,
  AUTOMATIC_INPUT: 6,
  SIZE_CONTROL: 7,
} as const;

export type FrameKindValue = (typeof FrameKind)[keyof typeof FrameKind];

export interface HerdrCoreFrame {
  readonly channel: number;
  readonly kind: number;
  readonly payload: Buffer;
}

export class HerdrCoreRpcError extends Error {
  readonly code: number;
  readonly kind: string;
  readonly hint?: string;

  constructor(options: {
    readonly code: number;
    readonly kind: string;
    readonly message: string;
    readonly hint?: string;
  }) {
    super(options.message);
    this.name = "HerdrCoreRpcError";
    this.code = options.code;
    this.kind = options.kind;
    this.hint = options.hint;
  }
}

export function encodeFrame(
  channel: number,
  kind: number,
  payload: Uint8Array = Buffer.alloc(0),
): Buffer {
  if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new Error(
      `herdr-core frame payload exceeds limit (${payload.byteLength} > ${MAX_FRAME_PAYLOAD_BYTES})`,
    );
  }
  const buf = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  buf.writeUInt32LE(channel >>> 0, 0);
  buf.writeUInt8(kind & 0xff, 4);
  buf.writeUInt32LE(payload.byteLength >>> 0, 5);
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
      buf,
      FRAME_HEADER_BYTES,
    );
  }
  return buf;
}

export function encodeCreditPayload(bytes: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(Math.max(0, Math.trunc(bytes)) >>> 0, 0);
  return buf;
}

export function decodeCreditPayload(payload: Buffer): number {
  if (payload.length < 4) return 0;
  return payload.readUInt32LE(0);
}

export function encodeResizePayload(cols: number, rows: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt16LE(Math.max(1, Math.min(65535, Math.trunc(cols))), 0);
  buf.writeUInt16LE(Math.max(1, Math.min(65535, Math.trunc(rows))), 2);
  return buf;
}

export function decodeResizePayload(
  payload: Buffer,
): { readonly cols: number; readonly rows: number } | null {
  if (payload.length < 4) return null;
  return {
    cols: payload.readUInt16LE(0),
    rows: payload.readUInt16LE(2),
  };
}

export function encodeFocusPayload(focused: boolean): Buffer {
  const buf = Buffer.allocUnsafe(1);
  buf.writeUInt8(focused ? 1 : 0, 0);
  return buf;
}

export function decodeFocusPayload(payload: Buffer): boolean {
  return payload.length >= 1 && payload.readUInt8(0) !== 0;
}

export class FrameDecoder {
  #chunks: Buffer[] = [];
  #headIndex = 0;
  #headOffset = 0;
  #byteLength = 0;
  readonly #maxPayloadBytes: number;

  constructor(maxPayloadBytes = MAX_FRAME_PAYLOAD_BYTES) {
    this.#maxPayloadBytes = maxPayloadBytes;
  }

  clear(): void {
    this.#chunks = [];
    this.#headIndex = 0;
    this.#headOffset = 0;
    this.#byteLength = 0;
  }

  #peekHeader(): Buffer {
    const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    let written = 0;
    let ci = this.#headIndex;
    let offset = this.#headOffset;
    while (written < FRAME_HEADER_BYTES && ci < this.#chunks.length) {
      const chunk = this.#chunks[ci]!;
      const toCopy = Math.min(
        chunk.length - offset,
        FRAME_HEADER_BYTES - written,
      );
      chunk.copy(out, written, offset, offset + toCopy);
      written += toCopy;
      ci += 1;
      offset = 0;
    }
    return out;
  }

  #consume(count: number): void {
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

  #readBytes(count: number): Buffer {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.#headIndex < this.#chunks.length) {
      const chunk = this.#chunks[this.#headIndex]!;
      const avail = chunk.length - this.#headOffset;
      const toCopy = Math.min(avail, count - written);
      chunk.copy(out, written, this.#headOffset, this.#headOffset + toCopy);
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
    return out;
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

  push(chunk: Buffer): HerdrCoreFrame[] {
    if (chunk.length > 0) {
      this.#chunks.push(chunk);
      this.#byteLength += chunk.length;
    }
    const frames: HerdrCoreFrame[] = [];

    while (this.#byteLength >= FRAME_HEADER_BYTES) {
      const header = this.#peekHeader();
      const channel = header.readUInt32LE(0);
      const kind = header.readUInt8(4);
      const length = header.readUInt32LE(5);
      if (length > this.#maxPayloadBytes) {
        this.clear();
        throw new Error(
          `herdr-core frame payload exceeds limit (${length} > ${this.#maxPayloadBytes})`,
        );
      }
      const total = FRAME_HEADER_BYTES + length;
      if (this.#byteLength < total) break;
      this.#consume(FRAME_HEADER_BYTES);
      const payload = length > 0 ? this.#readBytes(length) : Buffer.alloc(0);
      frames.push({ channel, kind, payload });
    }

    return frames;
  }
}

export interface HerdrCoreTransport {
  readonly readable: Readable;
  readonly writable: Writable;
  close(): void;
}

export interface HerdrCoreDialTarget {
  readonly socketPath?: string | null;
  readonly binaryPath?: string | null;
  readonly session?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly connectTransport?: () => Promise<HerdrCoreTransport>;
}

function assertSafeUnixSocket(socketPath: string): void {
  const info = lstatSync(socketPath);
  if (info.isSymbolicLink()) {
    throw new Error(`herdr-core socket must not be a symlink: ${socketPath}`);
  }
  if (!info.isSocket()) {
    throw new Error(
      `herdr-core socket path is not a Unix socket: ${socketPath}`,
    );
  }
  if ((info.mode & 0o002) !== 0) {
    throw new Error(
      `herdr-core socket must not be world-writable: ${socketPath}`,
    );
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(
      `herdr-core socket is not owned by the current user: ${socketPath}`,
    );
  }
}

export async function openHerdrCoreTransport(
  target: HerdrCoreDialTarget,
): Promise<HerdrCoreTransport> {
  if (target.connectTransport) {
    return target.connectTransport();
  }

  const platform = target.platform ?? process.platform;
  if (platform !== "win32" && target.socketPath) {
    assertSafeUnixSocket(target.socketPath);
    return await new Promise<HerdrCoreTransport>((resolve, reject) => {
      const socket: Duplex = net.createConnection({ path: target.socketPath! });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("Timed out connecting to herdr-core Unix socket"));
      }, DEFAULT_CONNECT_TIMEOUT_MS);
      timer.unref();
      const onError = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("error", onError);
        resolve({
          readable: socket,
          writable: socket,
          close: () => {
            if (!socket.destroyed) socket.destroy();
          },
        });
      });
    });
  }

  if (target.binaryPath) {
    const args = ["connect"];
    if (target.session && target.session !== "default") {
      if (!isValidHerdrCoreSession(target.session)) {
        throw new Error(`Invalid herdr-core session name: ${target.session}`);
      }
      args.push("--session", target.session);
    }
    const child = spawn(target.binaryPath, args, {
      env: target.env ?? process.env,
      // Ignore stderr so an unread stderr pipe can never deadlock hc connect.
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    return await new Promise<HerdrCoreTransport>((resolve, reject) => {
      let settled = false;
      const terminateChild = (): void => {
        try {
          child.stdin.end();
        } catch {
          // Ignore already-closed stdin.
        }
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill();
        } catch {
          return;
        }
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited process.
            }
          }
        }, CHILD_KILL_GRACE_MS);
        killTimer.unref();
        child.once("exit", () => clearTimeout(killTimer));
      };
      const spawnTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        terminateChild();
        reject(new Error("Timed out spawning herdr-core connect process"));
      }, DEFAULT_CONNECT_TIMEOUT_MS);
      spawnTimer.unref();

      const onError = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(spawnTimer);
        terminateChild();
        reject(err);
      };
      child.once("error", onError);
      child.once("spawn", () => {
        if (settled) {
          terminateChild();
          return;
        }
        settled = true;
        clearTimeout(spawnTimer);
        child.off("error", onError);
        // Prevent uncaught EventEmitter errors after spawn completes.
        child.on("error", () => terminateChild());
        let closed = false;
        resolve({
          readable: child.stdout,
          writable: child.stdin,
          close: () => {
            if (closed) return;
            closed = true;
            terminateChild();
          },
        });
      });
    });
  }

  throw new Error("herdr-core is not available on this machine.");
}

interface JsonRpcReply {
  readonly id?: number | string | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: {
      readonly kind?: string;
      readonly hint?: string;
    };
  };
}

function parseRpcError(reply: JsonRpcReply): HerdrCoreRpcError {
  const err = reply.error;
  return new HerdrCoreRpcError({
    code: typeof err?.code === "number" ? err.code : -32000,
    kind:
      typeof err?.data?.kind === "string"
        ? err.data.kind
        : typeof err?.message === "string"
          ? err.message
          : "internal",
    message: typeof err?.message === "string" ? err.message : "RPC failed",
    ...(typeof err?.data?.hint === "string" ? { hint: err.data.hint } : {}),
  });
}

/**
 * Executes a single JSON-RPC 2.0 request over a fresh connection to `herdr-core`.
 */
export async function callHerdrCoreRpc<T = unknown>(
  target: HerdrCoreDialTarget,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 15_000,
): Promise<T> {
  const transport = await openHerdrCoreTransport(target);
  const requestId = 1;
  const requestLine = `${JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method,
    params,
  })}\n`;

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    const timer = setTimeout(() => {
      finish(new Error(`herdr-core RPC "${method}" timed out`));
    }, timeoutMs);
    timer.unref();

    const finish = (err: Error | null, value?: T): void => {
      if (settled) return;
      settled = true;
      chunks = [];
      bufferedBytes = 0;
      clearTimeout(timer);
      transport.close();
      if (err) reject(err);
      else resolve(value as T);
    };

    transport.readable.on("data", (chunk: Buffer) => {
      if (settled || chunk.length === 0) return;
      if (bufferedBytes + chunk.length > MAX_FRAME_PAYLOAD_BYTES) {
        finish(new Error(`herdr-core RPC "${method}" response exceeded limit`));
        return;
      }
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      if (chunk.indexOf(0x0a) === -1) return;

      let combined =
        chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
      let newlineIndex = combined.indexOf(0x0a);
      while (newlineIndex !== -1) {
        const line = combined.subarray(0, newlineIndex).toString("utf8").trim();
        combined =
          newlineIndex + 1 === combined.length
            ? Buffer.alloc(0)
            : Buffer.from(combined.subarray(newlineIndex + 1));
        newlineIndex = combined.indexOf(0x0a);
        if (!line) continue;
        let parsed: JsonRpcReply;
        try {
          parsed = JSON.parse(line) as JsonRpcReply;
        } catch {
          continue;
        }
        if (parsed.id !== requestId) continue;
        if (parsed.error) {
          finish(parseRpcError(parsed));
        } else {
          finish(null, parsed.result as T);
        }
        return;
      }
      chunks = combined.length > 0 ? [combined] : [];
      bufferedBytes = combined.length;
    });

    transport.readable.once("error", (err) => finish(err));
    transport.readable.once("end", () => {
      if (!settled) {
        finish(new Error(`herdr-core connection ended during "${method}"`));
      }
    });
    transport.readable.once("close", () => {
      if (!settled) {
        finish(new Error(`herdr-core connection closed during "${method}"`));
      }
    });
    transport.writable.once("error", (err) => finish(err));
    try {
      transport.writable.write(requestLine);
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface FramedSessionHandlers {
  readonly onFrame?: (frame: HerdrCoreFrame) => void;
  readonly onClose?: (error?: Error) => void;
}

/**
 * Persistent framed `herdr-core` session (`hello({ generation: 1, framed: true })`)
 * multiplexing channel-0 JSON-RPC calls alongside live PTY attach channels.
 */
export class HerdrCoreFramedSession {
  readonly #transport: HerdrCoreTransport;
  readonly #decoder = new FrameDecoder();
  readonly #pending = new Map<number, PendingRpc>();
  readonly #handlers: FramedSessionHandlers;
  #nextId = 1;
  #closed = false;
  #framed = false;
  #handshakeBuffer: Buffer = Buffer.alloc(0);

  private constructor(
    transport: HerdrCoreTransport,
    handlers: FramedSessionHandlers,
  ) {
    this.#transport = transport;
    this.#handlers = handlers;
  }

  static async connect(
    target: HerdrCoreDialTarget,
    handlers: FramedSessionHandlers = {},
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<{
    readonly session: HerdrCoreFramedSession;
    readonly hello: Record<string, unknown>;
  }> {
    if (signal?.aborted) {
      throw new Error("herdr-core framed connect aborted");
    }
    const transport = await openHerdrCoreTransport(target);
    if (signal?.aborted) {
      transport.close();
      throw new Error("herdr-core framed connect aborted");
    }
    const session = new HerdrCoreFramedSession(transport, handlers);
    const hello = await session.#handshake(timeoutMs, signal);
    return { session, hello };
  }

  #handshake(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        reject(new Error("herdr-core framed hello handshake aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        this.close();
        reject(new Error("herdr-core framed hello handshake timed out"));
      }, timeoutMs);
      timer.unref();

      const onData = (chunk: Buffer): void => {
        if (this.#closed) return;
        if (!this.#framed) {
          if (
            this.#handshakeBuffer.length + chunk.length >
            MAX_HANDSHAKE_LINE_BYTES
          ) {
            settled = true;
            clearTimeout(timer);
            cleanupAbort();
            this.#handshakeBuffer = Buffer.alloc(0);
            this.close();
            reject(new Error("herdr-core framed hello reply exceeded limit"));
            return;
          }
          this.#handshakeBuffer =
            this.#handshakeBuffer.length === 0
              ? chunk
              : Buffer.concat([this.#handshakeBuffer, chunk]);
          const nl = this.#handshakeBuffer.indexOf(0x0a);
          if (nl === -1) return;
          const line = this.#handshakeBuffer.subarray(0, nl).toString("utf8");
          const trailing = Buffer.from(this.#handshakeBuffer.subarray(nl + 1));
          this.#handshakeBuffer = Buffer.alloc(0);
          clearTimeout(timer);
          cleanupAbort();

          let reply: JsonRpcReply;
          try {
            reply = JSON.parse(line) as JsonRpcReply;
          } catch (error) {
            settled = true;
            this.close();
            reject(
              new Error(
                `Invalid hello reply from herdr-core: ${String(error)}`,
              ),
            );
            return;
          }
          if (reply.error) {
            settled = true;
            this.close();
            reject(parseRpcError(reply));
            return;
          }
          const result = (reply.result ?? {}) as Record<string, unknown>;
          if (result.framed !== true) {
            settled = true;
            this.close();
            reject(new Error("herdr-core did not accept framed mode"));
            return;
          }

          this.#framed = true;
          settled = true;
          resolve(result);
          if (trailing.length > 0) {
            this.#consumeFramedBytes(trailing);
          }
          return;
        }

        this.#consumeFramedBytes(chunk);
      };

      const onEnd = (err?: Error): void => {
        clearTimeout(timer);
        cleanupAbort();
        this.#handshakeBuffer = Buffer.alloc(0);
        if (!settled) {
          settled = true;
          reject(err ?? new Error("herdr-core closed before hello completed"));
        }
        this.#failAll(err);
        this.#transport.close();
      };

      this.#transport.readable.on("data", onData);
      this.#transport.readable.once("error", (err) => onEnd(err));
      this.#transport.readable.once("end", () => onEnd());
      this.#transport.readable.once("close", () => onEnd());
      this.#transport.writable.once("error", (err) => onEnd(err));

      const helloReq = `${JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "hello",
        params: { generation: 1, framed: true },
      })}\n`;
      try {
        this.#transport.writable.write(helloReq);
      } catch (err) {
        onEnd(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #consumeFramedBytes(chunk: Buffer): void {
    let frames: HerdrCoreFrame[];
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.#failAll(err);
      this.close();
      return;
    }

    for (const frame of frames) {
      if (frame.channel === RPC_CHANNEL && frame.kind === FrameKind.DATA) {
        this.#handleRpcPayload(frame.payload);
      } else {
        this.#handlers.onFrame?.(frame);
      }
    }
  }

  #handleRpcPayload(payload: Buffer): void {
    let reply: JsonRpcReply;
    try {
      reply = JSON.parse(payload.toString("utf8")) as JsonRpcReply;
    } catch {
      return;
    }
    if (typeof reply.id !== "number") return;
    const entry = this.#pending.get(reply.id);
    if (!entry) return;
    this.#pending.delete(reply.id);
    clearTimeout(entry.timer);
    if (reply.error) {
      entry.reject(parseRpcError(reply));
    } else {
      entry.resolve(reply.result);
    }
  }

  #failAll(err?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#decoder.clear();
    const reason = err ?? new Error("herdr-core framed session closed");
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.#handlers.onClose?.(err);
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (
      this.#closed ||
      !this.#framed ||
      this.#transport.writable.destroyed ||
      this.#transport.writable.writableEnded
    ) {
      return Promise.reject(new Error("herdr-core framed session is not open"));
    }
    if (this.#pending.size >= MAX_PENDING_RPCS) {
      return Promise.reject(
        new Error("herdr-core framed session has too many pending RPCs"),
      );
    }
    const id = this.#nextId++;
    const body = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      "utf8",
    );
    let encoded: Buffer;
    try {
      encoded = encodeFrame(RPC_CHANNEL, FrameKind.DATA, body);
    } catch (err) {
      return Promise.reject(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`herdr-core framed RPC "${method}" timed out`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.#transport.writable.write(encoded);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendFrame(channel: number, kind: number, payload?: Uint8Array): void {
    if (
      this.#closed ||
      !this.#framed ||
      this.#transport.writable.destroyed ||
      this.#transport.writable.writableEnded
    ) {
      return;
    }
    try {
      this.#transport.writable.write(encodeFrame(channel, kind, payload));
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.#failAll(err);
      this.close();
    }
  }

  sendData(channel: number, data: Uint8Array): void {
    this.sendFrame(channel, FrameKind.DATA, data);
  }

  sendCredit(channel: number, bytes: number): void {
    if (bytes <= 0) return;
    this.sendFrame(channel, FrameKind.CREDIT, encodeCreditPayload(bytes));
  }

  sendResize(channel: number, cols: number, rows: number): void {
    this.sendFrame(channel, FrameKind.RESIZE, encodeResizePayload(cols, rows));
  }

  sendFocus(channel: number, focused: boolean): void {
    this.sendFrame(channel, FrameKind.FOCUS, encodeFocusPayload(focused));
  }

  sendCloseChannel(channel: number): void {
    this.sendFrame(channel, FrameKind.CLOSE);
  }

  close(): void {
    if (!this.#closed) {
      this.#failAll();
    }
    this.#transport.close();
  }
}
