import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  detectHerdrCore,
  hasExistingHerdrCoreState,
  isValidHerdrCoreSession,
  resolveHerdrCoreSession,
  resolveHerdrCoreSocketPath,
} from "./herdr-core/detector.js";
import {
  decodeAndValidatePutBase64,
  HerdrCoreLocalBridge,
  isLoopbackHostHeader,
  validatePutFilename,
} from "./herdr-core/local-bridge.js";
import {
  callHerdrCoreRpc,
  encodeFrame,
  FrameDecoder,
  FrameKind,
  HerdrCoreFramedSession,
  MAX_FRAME_PAYLOAD_BYTES,
  openHerdrCoreTransport,
  type HerdrCoreFrame,
  type HerdrCoreTransport,
} from "./herdr-core/protocol.js";
import {
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  HerdrCoreWorktreeService,
} from "./herdr-core/worktree-service.js";
import {
  acceptWebSocket,
  encodeServerWsFrame,
  isValidWireCloseCode,
  WsOpcode,
} from "./herdr-core/ws-server.js";
import { silentLog } from "./test-support.js";

async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-hc-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function encodeClientWsFrame(options: {
  readonly fin?: boolean;
  readonly rsv?: number;
  readonly opcode: number;
  readonly masked?: boolean;
  readonly payload?: Buffer;
  readonly force64BitMsb?: boolean;
}): Buffer {
  const fin = options.fin ?? true;
  const rsv = (options.rsv ?? 0) & 0x07;
  const masked = options.masked ?? true;
  const payload = options.payload ?? Buffer.alloc(0);
  const len = payload.length;

  let headerLen = 2;
  if (options.force64BitMsb || len > 0xffff) headerLen = 10;
  else if (len >= 126) headerLen = 4;

  const maskLen = masked ? 4 : 0;
  const out = Buffer.allocUnsafe(headerLen + maskLen + len);
  out[0] = (fin ? 0x80 : 0) | (rsv << 4) | (options.opcode & 0x0f);

  if (options.force64BitMsb) {
    out[1] = (masked ? 0x80 : 0) | 127;
    out.writeBigUInt64BE((1n << 63n) | BigInt(len), 2);
  } else if (len < 126) {
    out[1] = (masked ? 0x80 : 0) | len;
  } else if (len <= 0xffff) {
    out[1] = (masked ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = (masked ? 0x80 : 0) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  if (masked) {
    const mask = randomBytes(4);
    mask.copy(out, headerLen);
    for (let i = 0; i < len; i += 1) {
      out[headerLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
    }
  } else if (len > 0) {
    payload.copy(out, headerLen);
  }
  return out;
}

class MemoryDuplex extends Duplex {
  readonly written: Buffer[] = [];
  throwOnWrite = false;

  override _read(): void {}

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.written.push(Buffer.from(chunk));
    callback();
  }

  override write(
    chunk: unknown,
    encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
    cb?: (error: Error | null | undefined) => void,
  ): boolean {
    if (this.throwOnWrite) {
      throw new Error("synchronous write failure");
    }
    if (typeof encodingOrCb === "string") {
      return super.write(chunk, encodingOrCb, cb);
    }
    return super.write(chunk, encodingOrCb);
  }

  pushIncoming(chunk: Buffer): void {
    this.emit("data", chunk);
  }
}

function makeWsUpgradeReq(
  overrides: Partial<{
    readonly method: string | undefined;
    readonly headers: http.IncomingHttpHeaders;
  }> = {},
): IncomingMessage {
  const key = randomBytes(16).toString("base64");
  return {
    method: "method" in overrides ? overrides.method : "GET",
    headers: {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": key,
      "sec-websocket-version": "13",
      ...overrides.headers,
    },
  } as unknown as IncomingMessage;
}

describe("herdr-core detector session, socket path, and state-probe guards [79e92ce8d, 9b702999b, 2a2764530]", () => {
  it("validates session names strictly and always resolves a safe fallback session", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), (raw) => {
        const expected =
          raw.length > 0 &&
          raw.length <= 128 &&
          raw !== "." &&
          raw !== ".." &&
          !raw.startsWith("-") &&
          !raw.includes("/") &&
          !raw.includes("\\") &&
          !/\p{Cc}/u.test(raw);
        expect(isValidHerdrCoreSession(raw)).toBe(expected);

        const resolved = resolveHerdrCoreSession({ HC_SESSION: raw });
        expect(isValidHerdrCoreSession(resolved)).toBe(true);
        const trimmed = raw.trim();
        expect(resolved).toBe(
          trimmed && isValidHerdrCoreSession(trimmed) ? trimmed : "default",
        );
      }),
      { numRuns: 100 },
    );
  });

  it("rejects relative, UNC, device, double-slash, control-char, and oversized HC_SOCKET/XDG overrides", () => {
    const unsafeOverrideArb = fc.oneof(
      fc.constant("relative/path.sock"),
      fc.constant("\\\\server\\share\\hc.sock"),
      fc.constant("\\\\.\\pipe\\hc"),
      fc.constant("\\\\?\\C:\\hc.sock"),
      fc.constant("//network/share/hc.sock"),
      fc.constant("\\root-relative\\hc.sock"),
      fc.constant("/tmp/bad\x00.sock"),
      fc.constant("/tmp/bad\n.sock"),
      fc.constant("/" + "a".repeat(4100)),
    );

    fc.assert(
      fc.property(
        fc.constantFrom<NodeJS.Platform>("darwin", "linux", "win32"),
        unsafeOverrideArb,
        fc.stringMatching(/^[a-zA-Z0-9_]{1,16}$/u),
        (platform, badOverride, session) => {
          const homeDir =
            platform === "win32" ? "C:\\Users\\tester" : "/Users/tester";
          const resolved = resolveHerdrCoreSocketPath({
            platform,
            homeDir,
            env: {
              HC_SESSION: session,
              HC_SOCKET: badOverride,
              XDG_STATE_HOME: badOverride,
              LOCALAPPDATA: badOverride,
            },
          });
          expect(resolved).not.toBeNull();
          expect(resolved).not.toBe(badOverride);
          expect(resolved!).toContain(session);
          expect(resolved!).toContain(`${session}.sock`);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("guards hc server status --json behind hasExistingHerdrCoreState on win32 and ignores .pipe on POSIX", async () => {
    const markerKinds = [
      "socket",
      "session.pid",
      "server.pid",
      "pid",
      "session.lock",
      "server.lock",
      "lock",
      "session.pipe",
    ] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<NodeJS.Platform>("win32", "darwin", "linux"),
        fc.stringMatching(/^[a-z0-9_]{1,12}$/u),
        fc.subarray([...markerKinds]),
        async (platform, session, presentMarkers) => {
          const pathApi = platform === "win32" ? path.win32 : path.posix;
          const dir =
            platform === "win32"
              ? `C:\\Users\\t\\AppData\\Local\\herdr-core\\${session}`
              : `/Users/t/.local/state/herdr-core/${session}`;
          const socketPath = pathApi.join(dir, `${session}.sock`);
          const present = new Set<string>();
          for (const m of presentMarkers) {
            if (m === "socket") present.add(socketPath);
            else if (m === "session.pid")
              present.add(pathApi.join(dir, `${session}.pid`));
            else if (m === "session.lock")
              present.add(pathApi.join(dir, `${session}.lock`));
            else if (m === "session.pipe")
              present.add(pathApi.join(dir, `${session}.pipe`));
            else present.add(pathApi.join(dir, m));
          }

          const hasState = hasExistingHerdrCoreState({
            socketPath,
            session,
            platform,
            exists: (c) => present.has(c),
          });

          const expectedState =
            platform === "win32"
              ? presentMarkers.length > 0
              : presentMarkers.some((m) => m !== "session.pipe");
          expect(hasState).toBe(expectedState);
          expect(
            hasExistingHerdrCoreState({
              socketPath: null,
              session,
              platform,
              exists: () => true,
            }),
          ).toBe(false);

          // detectHerdrCore must never invoke `server status --json` when no state exists.
          const invokedArgs: (readonly string[])[] = [];
          const fakeBin =
            platform === "win32"
              ? "C:\\Users\\t\\.local\\bin\\hc.exe"
              : "/Users/t/.local/bin/hc";
          await detectHerdrCore({
            platform,
            homeDir: platform === "win32" ? "C:\\Users\\t" : "/Users/t",
            env: { HC_SESSION: session },
            exists: (c) => present.has(c),
            isSocket: () => false,
            isExecutable: (c) => c === fakeBin,
            runCommand: async (_file, args) => {
              invokedArgs.push(args);
              return { stdout: '{"pid": 1234}', stderr: "" };
            },
          });

          const calledStatus = invokedArgs.some(
            (a) => a[0] === "server" && a[1] === "status",
          );
          if (platform === "win32" && !present.has(socketPath)) {
            expect(calledStatus).toBe(expectedState);
          } else {
            expect(calledStatus).toBe(false);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("herdr-core local bridge validation and HTTP/WS boundaries [79e92ce8d, 2a2764530]", () => {
  it("validates loopback Host headers, strict base64 decoding, and put filenames across adversarial inputs", () => {
    // isLoopbackHostHeader
    fc.assert(
      fc.property(
        fc.constantFrom("127.0.0.1", "localhost", "LOCALHOST", "[::1]"),
        fc.integer({ min: 1, max: 65535 }),
        fc.integer({ min: 1, max: 65535 }),
        (host, port, otherPort) => {
          expect(isLoopbackHostHeader(`${host}:${port}`, port)).toBe(true);
          expect(isLoopbackHostHeader(host, port)).toBe(true);
          if (port !== otherPort) {
            expect(isLoopbackHostHeader(`${host}:${otherPort}`, port)).toBe(
              false,
            );
          }
        },
      ),
      { numRuns: 80 },
    );

    const nonLoopbackHostArb = fc.constantFrom(
      "evil.example:8080",
      "127.0.0.1.evil.com:8080",
      "localhost.evil.com",
      "127.0.0.1:0",
      "127.0.0.1:70000",
      "127.0.0.1:abc",
      "[::1]:99999",
      "::1:8080",
      "127.0.0.1\r\nX-Injected: 1",
      "",
      "192.168.1.1:8080",
    );
    fc.assert(
      fc.property(nonLoopbackHostArb, (badHost) => {
        expect(isLoopbackHostHeader(badHost, 8080)).toBe(false);
      }),
      { numRuns: 40 },
    );

    // decodeAndValidatePutBase64
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 0, maxLength: 256 }),
        fc.integer({ min: 0, max: 256 }),
        (bytes, maxBytes) => {
          const b64 = Buffer.from(bytes).toString("base64");
          const res = decodeAndValidatePutBase64(b64, maxBytes);
          if (bytes.byteLength <= maxBytes) {
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.bytes).toBe(bytes.byteLength);
              expect(res.normalized).toBe(b64);
            }
          } else {
            expect(res.ok).toBe(false);
            if (!res.ok) {
              expect(res.status).toBe(413);
            }
          }
        },
      ),
      { numRuns: 80 },
    );

    const invalidBase64Arb = fc.oneof(
      fc.constant<unknown>(12345),
      fc.constant<unknown>(null),
      fc.constant<unknown>("abc"),
      fc.constant<unknown>("!!!!"),
      fc.constant<unknown>("a=b="),
      fc.constant<unknown>("ab$cd==="),
    );
    fc.assert(
      fc.property(invalidBase64Arb, (bad) => {
        const res = decodeAndValidatePutBase64(bad, 1024);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe(400);
      }),
      { numRuns: 30 },
    );

    // validatePutFilename: exact specification check across arbitrary strings and unknown values.
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 270 }),
          fc.constant<unknown>(null),
          fc.constant<unknown>(42),
          fc.constant<unknown>("bad\x00name"),
          fc.constant("bad\x1fname"),
          fc.constant("bad\x7fname"),
          fc.constant(".."),
          fc.constant("."),
          fc.constant("a/b"),
          fc.constant("a\\b"),
        ),
        (raw) => {
          const out = validatePutFilename(raw);
          if (typeof raw !== "string") {
            expect(out).toBeNull();
            return;
          }
          const trimmed = raw.trim();
          let hasControl = false;
          for (let i = 0; i < trimmed.length; i += 1) {
            const c = trimmed.charCodeAt(i);
            if (c < 0x20 || c === 0x7f) {
              hasControl = true;
              break;
            }
          }
          const valid =
            trimmed.length > 0 &&
            trimmed.length <= 255 &&
            trimmed !== "." &&
            trimmed !== ".." &&
            !trimmed.includes("/") &&
            !trimmed.includes("\\") &&
            !hasControl;
          if (!valid) {
            expect(out).toBeNull();
          } else {
            expect(out).toBe(trimmed);
            expect(validatePutFilename(out)).toBe(out);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects HTTP ?token= query auth, malformed URLs, and excess WS upgrade sessions on HerdrCoreLocalBridge", async () => {
    const token = "bridge_pbt_secret_token_1234";
    const bridge = new HerdrCoreLocalBridge({
      port: 0,
      token,
      maxSessions: 1,
      dialTargetOverride: () => ({
        connectTransport: async (): Promise<HerdrCoreTransport> => {
          const readable = new PassThrough();
          const writable = new PassThrough();
          return {
            readable,
            writable,
            close: () => {
              readable.end();
              writable.end();
            },
          };
        },
      }),
      log: silentLog,
    });
    const port = await bridge.start();
    const openSockets: net.Socket[] = [];
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(
            `/herdr-core/status?token=${token}`,
            `/herdr-core/terminals?token=${token}`,
          ),
          async (queryAuthPath) => {
            const status = await new Promise<number>((resolve, reject) => {
              http
                .get(
                  {
                    hostname: "127.0.0.1",
                    port,
                    path: queryAuthPath,
                  },
                  (res) => {
                    res.resume();
                    res.on("end", () => resolve(res.statusCode ?? 0));
                  },
                )
                .on("error", reject);
            });
            expect(status).toBe(401);
          },
        ),
        { numRuns: 6 },
      );

      // Malformed double-slash path fails closed with 400.
      const doubleSlashStatus = await new Promise<number>((resolve, reject) => {
        http
          .get(
            {
              hostname: "127.0.0.1",
              port,
              path: "//evil.example/herdr-core/status",
              headers: { authorization: `Bearer ${token}` },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          )
          .on("error", reject);
      });
      expect(doubleSlashStatus).toBe(400);

      // Open 1 WS attach session to fill maxSessions=1; sending control before ready returns SESSION_NOT_READY.
      const firstStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          openSockets.push(sock);
          const key = randomBytes(16).toString("base64");
          sock.write(
            [
              `GET /herdr-core/attach?address=term-1&token=${token} HTTP/1.1`,
              `Host: 127.0.0.1:${port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Key: ${key}`,
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        sock.once("data", (chunk) => {
          resolve(chunk.toString("utf8").split("\r\n")[0] ?? "");
        });
        sock.on("error", reject);
      });
      expect(firstStatus).toContain("101");

      // Second WS upgrade beyond maxSessions (1) is rejected with 503.
      const upgradeStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          const key = randomBytes(16).toString("base64");
          sock.write(
            [
              `GET /herdr-core/attach?address=term-2&token=${token} HTTP/1.1`,
              `Host: 127.0.0.1:${port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Key: ${key}`,
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        const chunks: Buffer[] = [];
        sock.on("data", (c) =>
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c),
        );
        sock.on("end", () =>
          resolve(
            Buffer.concat(chunks).toString("utf8").split("\r\n")[0] ?? "",
          ),
        );
        sock.on("error", reject);
      });
      expect(upgradeStatus).toContain("503");
    } finally {
      for (const s of openSockets) s.destroy();
      await bridge.stop();
    }
  });
});

describe("herdr-core FrameDecoder, RPC framing, and Unix socket guards [79e92ce8d, 2a2764530]", () => {
  it("round-trips arbitrary frame sequences across arbitrary chunk splits and resets on overflow", () => {
    const frameArb = fc.record({
      channel: fc.integer({ min: 0, max: 0xffffffff }),
      kind: fc.integer({ min: 0, max: 255 }),
      payload: fc.uint8Array({ minLength: 0, maxLength: 128 }),
    });

    fc.assert(
      fc.property(
        fc.array(frameArb, { minLength: 1, maxLength: 10 }),
        fc.array(fc.integer({ min: 1, max: 32 }), {
          minLength: 1,
          maxLength: 20,
        }),
        (frames, chunkSizes) => {
          const encoded = Buffer.concat(
            frames.map((f) => encodeFrame(f.channel, f.kind, f.payload)),
          );
          const decoder = new FrameDecoder(1024);
          const decoded: HerdrCoreFrame[] = [];
          let offset = 0;
          let stepIdx = 0;
          while (offset < encoded.length) {
            const size = chunkSizes[stepIdx % chunkSizes.length]!;
            stepIdx += 1;
            const part = encoded.subarray(offset, offset + size);
            decoded.push(...decoder.push(part));
            offset += size;
          }
          expect(decoded).toHaveLength(frames.length);
          for (let i = 0; i < frames.length; i += 1) {
            expect(decoded[i]!.channel).toBe(frames[i]!.channel);
            expect(decoded[i]!.kind).toBe(frames[i]!.kind);
            expect(
              Buffer.compare(
                decoded[i]!.payload,
                Buffer.from(frames[i]!.payload),
              ),
            ).toBe(0);
          }
        },
      ),
      { numRuns: 100 },
    );

    // Oversized frame throws and resets decoder state cleanly.
    fc.assert(
      fc.property(
        fc.integer({ min: 8, max: 128 }),
        fc.integer({ min: 1, max: 1024 }),
        (limit, excess) => {
          const decoder = new FrameDecoder(limit);
          const badHeader = Buffer.alloc(9);
          badHeader.writeUInt32LE(1, 0);
          badHeader.writeUInt8(FrameKind.DATA, 4);
          badHeader.writeUInt32LE(limit + excess, 5);
          expect(() => decoder.push(badHeader)).toThrow(/exceeds limit/iu);

          // After reset, valid frames still decode cleanly.
          const good = encodeFrame(2, FrameKind.DATA, Buffer.from("ok"));
          const res = decoder.push(good);
          expect(res).toHaveLength(1);
          expect(res[0]!.payload.toString("utf8")).toBe("ok");
        },
      ),
      { numRuns: 50 },
    );

    // encodeFrame rejects payloads exceeding MAX_FRAME_PAYLOAD_BYTES (using lightweight fake view).
    const oversizeStub = {
      byteLength: MAX_FRAME_PAYLOAD_BYTES + 1,
    } as unknown as Uint8Array;
    expect(() => encodeFrame(0, FrameKind.DATA, oversizeStub)).toThrow(
      /exceeds limit/iu,
    );
  });

  it("decodes multi-byte UTF-8 JSON-RPC replies across arbitrary byte splits and guards framed session errors", async () => {
    const unicodeTextArb = fc.array(
      fc.constantFrom(
        "ascii",
        "\u4f60\u597d\u4e16\u754c",
        "\u{1F680}\u{1F525}",
        "\u00e9\u00fc\u00df",
      ),
      { minLength: 1, maxLength: 6 },
    );

    await fc.assert(
      fc.asyncProperty(
        unicodeTextArb,
        fc.integer({ min: 1, max: 5 }),
        async (parts, chunkLen) => {
          const expectedText = parts.join("-");
          const replyBuf = Buffer.from(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: expectedText } })}\n`,
            "utf8",
          );
          const result = await callHerdrCoreRpc<{ readonly text: string }>(
            {
              connectTransport: async (): Promise<HerdrCoreTransport> => {
                const readable = new PassThrough();
                const writable = new PassThrough();
                writable.once("data", () => {
                  for (let i = 0; i < replyBuf.length; i += chunkLen) {
                    readable.write(replyBuf.subarray(i, i + chunkLen));
                  }
                });
                return {
                  readable,
                  writable,
                  close: () => {
                    readable.end();
                    writable.end();
                  },
                };
              },
            },
            "test.echo",
          );
          expect(result.text).toBe(expectedText);
        },
      ),
      { numRuns: 25 },
    );

    // Oversized framed hello handshake line (> 1 MiB) rejects cleanly.
    await expect(
      HerdrCoreFramedSession.connect({
        connectTransport: async (): Promise<HerdrCoreTransport> => {
          const readable = new PassThrough();
          const writable = new PassThrough();
          writable.once("data", () => {
            readable.write(Buffer.alloc(1024 * 1024 + 64, 0x61));
          });
          return {
            readable,
            writable,
            close: () => {
              readable.end();
              writable.end();
            },
          };
        },
      }),
    ).rejects.toThrow(/exceeded limit/iu);

    // Synchronous writable.write throw in call/sendFrame is caught without uncaught exceptions.
    const duplexOut = new MemoryDuplex();
    const readable = new PassThrough();
    duplexOut.on("finish", () => {});
    let onCloseCalled = false;
    const connectPromise = HerdrCoreFramedSession.connect(
      {
        connectTransport: async () => ({
          readable,
          writable: duplexOut,
          close: () => {
            readable.end();
          },
        }),
      },
      {
        onClose: () => {
          onCloseCalled = true;
        },
      },
    );
    readable.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 0, result: { framed: true } })}\n`,
    );
    const { session } = await connectPromise;
    duplexOut.throwOnWrite = true;
    await expect(session.call("ping")).rejects.toThrow(/write failure/iu);
    expect(() =>
      session.sendFrame(1, FrameKind.DATA, Buffer.from("x")),
    ).not.toThrow();
    expect(onCloseCalled).toBe(true);
    session.close();
  });

  it("enforces assertSafeUnixSocket on POSIX targets and rejects invalid sessions before spawning binaryPath", async () => {
    // Invalid session names must reject BEFORE spawning any process.
    const invalidSessionArb = fc.constantFrom(
      ".",
      "..",
      "-bad-flag",
      "a/b",
      "a\\b",
      "bad\x00session",
      "a".repeat(129),
    );
    await fc.assert(
      fc.asyncProperty(invalidSessionArb, async (badSession) => {
        await expect(
          openHerdrCoreTransport({
            platform: "win32",
            binaryPath: "/nonexistent/must-not-spawn",
            session: badSession,
          }),
        ).rejects.toThrow(/Invalid herdr-core session name/iu);
      }),
      { numRuns: 14 },
    );

    if (process.platform === "win32") return;

    await withTempDirAsync(async (dir) => {
      // Regular file, directory, symlink, and world-writable Unix socket are all rejected.
      const regFile = path.join(dir, "reg.sock");
      writeFileSync(regFile, "not a socket");
      await expect(
        openHerdrCoreTransport({ socketPath: regFile }),
      ).rejects.toThrow(/not a Unix socket/iu);

      const subDir = path.join(dir, "dir.sock");
      mkdirSync(subDir);
      await expect(
        openHerdrCoreTransport({ socketPath: subDir }),
      ).rejects.toThrow(/not a Unix socket/iu);

      const realSockPath = path.join(dir, "real.sock");
      const server = net.createServer();
      await new Promise<void>((resolve) =>
        server.listen(realSockPath, resolve),
      );
      try {
        const symSock = path.join(dir, "sym.sock");
        symlinkSync(realSockPath, symSock);
        await expect(
          openHerdrCoreTransport({ socketPath: symSock }),
        ).rejects.toThrow(/must not be a symlink/iu);

        // World-writable socket modes (mode & 0o002) !== 0 are rejected; 0o600 succeeds.
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(0o602, 0o666, 0o777, 0o600, 0o640, 0o700),
            async (mode) => {
              chmodSync(realSockPath, mode);
              if ((mode & 0o002) !== 0) {
                await expect(
                  openHerdrCoreTransport({ socketPath: realSockPath }),
                ).rejects.toThrow(/world-writable/iu);
              } else {
                const transport = await openHerdrCoreTransport({
                  socketPath: realSockPath,
                });
                transport.close();
              }
            },
          ),
          { numRuns: 12 },
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});

describe("herdr-core WorktreeService git hardening and file confinement [79e92ce8d, 780b7adf7]", () => {
  it("strips all GIT_* keys case-insensitively in hardenedGitEnv and configures safe git prefix args", () => {
    const gitKeyArb = fc
      .tuple(
        fc.constantFrom("GIT_", "git_", "Git_", "gIt_"),
        fc.stringMatching(/^[A-Za-z0-9_]{1,16}$/u),
      )
      .map(([p, s]) => `${p}${s}`);
    const benignKeyArb = fc
      .stringMatching(/^[A-Z][A-Z0-9_]{1,14}$/u)
      .filter(
        (k) => !k.toUpperCase().startsWith("GIT_") && k !== "GCM_INTERACTIVE",
      );

    fc.assert(
      fc.property(
        fc.dictionary(gitKeyArb, fc.string({ maxLength: 20 })),
        fc.dictionary(benignKeyArb, fc.string({ maxLength: 20 })),
        fc.constantFrom<NodeJS.Platform>("darwin", "linux", "win32"),
        (gitVars, benignVars, platform) => {
          const inputEnv: Record<string, string> = {
            ...benignVars,
            ...gitVars,
          };
          const out = hardenedGitEnv(inputEnv);

          for (const k of Object.keys(out)) {
            if (k.toUpperCase().startsWith("GIT_")) {
              expect([
                "GIT_TERMINAL_PROMPT",
                "GIT_LITERAL_PATHSPECS",
                "GIT_NO_LAZY_FETCH",
                "GIT_ALLOW_PROTOCOL",
              ]).toContain(k);
            }
          }
          expect(out.GIT_TERMINAL_PROMPT).toBe("0");
          expect(out.GIT_LITERAL_PATHSPECS).toBe("1");
          expect(out.GIT_NO_LAZY_FETCH).toBe("1");
          expect(out.GIT_ALLOW_PROTOCOL).toBe("");
          expect(out.GCM_INTERACTIVE).toBe("never");
          for (const [k, v] of Object.entries(benignVars)) {
            expect(out[k]).toBe(v);
          }

          const args = hardenedGitPrefixArgs(platform);
          expect(args).toContain("core.fsmonitor=false");
          expect(args).toContain("protocol.ext.allow=never");
          expect(args).toContain(
            `core.hooksPath=${platform === "win32" ? "NUL" : "/dev/null"}`,
          );
          expect(args).toContain("diff.external=");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("confines inspectFile against escaping/sensitive targets, preserves UTF-8 on truncation, and counts dirty entries", async () => {
    await withTempDirAsync(async (baseDir) => {
      const repoDir = path.join(baseDir, "repo");
      const outsideDir = path.join(baseDir, "outside");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, "leak.txt");
      writeFileSync(outsideFile, "LEAK");

      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "tester@linger.dev",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "tester@linger.dev",
      };
      writeFileSync(path.join(repoDir, "seed.txt"), "seed\n");
      execFileSync("git", ["init", "-b", "main"], {
        cwd: repoDir,
        env: gitEnv,
      });
      execFileSync("git", ["add", "seed.txt"], { cwd: repoDir, env: gitEnv });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        env: gitEnv,
      });

      writeFileSync(path.join(repoDir, ".env"), "SECRET=1\n");
      symlinkSync(outsideFile, path.join(repoDir, "escape-link.txt"));
      // Multi-byte UTF-8 file larger than MIN_FILE_READ_BYTES (1024).
      const utf8Content = "\u4f60\u597d\u{1F680}abc".repeat(300);
      writeFileSync(path.join(repoDir, "utf8.txt"), utf8Content, "utf8");

      const svc = new HerdrCoreWorktreeService({
        stateDir: path.join(baseDir, "state"),
        detectPr: async () => null,
      });
      const repoReal = realpathSync(repoDir);

      // Escaping, UNC, traversal, and sensitive paths are always blocked.
      fc.assert(
        fc.property(
          fc.constantFrom(
            "../outside/leak.txt",
            "escape-link.txt",
            ".env",
            ".git/HEAD",
            "\\\\server\\share\\file.txt",
          ),
          (badPath) => {
            const res = svc.inspectFile(repoReal, badPath);
            expect(res.ok).toBe(false);
          },
        ),
        { numRuns: 20 },
      );

      // UTF-8 truncation at arbitrary byte caps never splits a multi-byte character (no U+FFFD).
      fc.assert(
        fc.property(fc.integer({ min: 1024, max: 3500 }), (maxBytes) => {
          const res = svc.inspectFile(repoReal, "utf8.txt", maxBytes);
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.data.content).not.toContain("\uFFFD");
            expect(
              Buffer.byteLength(res.data.content, "utf8"),
            ).toBeLessThanOrEqual(maxBytes);
            expect(utf8Content.startsWith(res.data.content)).toBe(true);
          }
        }),
        { numRuns: 30 },
      );

      // Dirty entry counting via removeWorktree matches exact count of dirty/untracked files.
      const created = await svc.createWorktree({
        repo_path: repoReal,
        branch: "linger/pbt-dirty-count",
      });
      expect(created.ok).toBe(true);
      if (created.ok) {
        const childPath = created.data.path;
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 1, max: 4 }),
            async (dirtyCount) => {
              for (let i = 0; i < 4; i += 1) {
                rmSync(path.join(childPath, `dirty_${i}.txt`), { force: true });
              }
              for (let i = 0; i < dirtyCount; i += 1) {
                writeFileSync(
                  path.join(childPath, `dirty_${i}.txt`),
                  `d${i}\n`,
                );
              }
              const rem = await svc.removeWorktree({
                path: childPath,
                force: false,
              });
              expect(rem.ok).toBe(false);
              if (!rem.ok) {
                expect(rem.code).toBe("WORKTREE_DIRTY");
                expect(rem.message).toContain(
                  `Worktree has ${dirtyCount} uncommitted change(s)`,
                );
              }
            },
          ),
          { numRuns: 4 },
        );
      }
    });
  });
});

describe("herdr-core WebSocket RFC 6455 handshake, close codes, and frame parser [79e92ce8d, 2a2764530]", () => {
  it("validates RFC 6455 §7.4 wire close codes and rejects malformed upgrade handshakes", () => {
    const validWire = new Set([
      1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014,
    ]);
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -100, max: 6000 }),
          fc.constant(Number.NaN),
          fc.constant(1000.5),
        ),
        (code) => {
          const expected =
            Number.isInteger(code) &&
            (validWire.has(code) || (code >= 3000 && code <= 4999));
          expect(isValidWireCloseCode(code)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );

    // Handshake rejects invalid method, upgrade, connection, version, or Sec-WebSocket-Key.
    fc.assert(
      fc.property(
        fc.constantFrom("POST", "PUT", "DELETE", "GET"),
        fc.constantFrom("websocket", "http/2", ""),
        fc.constantFrom("Upgrade", "keep-alive, Upgrade", "keep-alive"),
        fc.constantFrom("13", "12", "8", undefined),
        fc.constantFrom(
          randomBytes(16).toString("base64"),
          "short==",
          "not-valid-key-length!!==",
          undefined,
        ),
        (method, upgrade, connection, version, wsKey) => {
          const sock = new MemoryDuplex();
          const req = makeWsUpgradeReq({
            method,
            headers: {
              upgrade,
              connection,
              "sec-websocket-version": version,
              "sec-websocket-key": wsKey,
            },
          });
          const conn = acceptWebSocket(req, sock, Buffer.alloc(0), {});
          const shouldAccept =
            method === "GET" &&
            upgrade === "websocket" &&
            connection.toLowerCase().includes("upgrade") &&
            version === "13" &&
            typeof wsKey === "string" &&
            /^[A-Za-z0-9+/]{22}==$/u.test(wsKey);
          if (shouldAccept) {
            expect(conn).not.toBeNull();
            conn?.close();
          } else {
            expect(conn).toBeNull();
            const raw = Buffer.concat(sock.written).toString("utf8");
            expect(raw).toContain("400 Bad Request");
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("reassembles fragmented messages with interleaved PINGs across arbitrary chunking and closes on protocol violations", () => {
    // Fragmented BINARY/TEXT with interleaved PING across arbitrary TCP chunking.
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 0, maxLength: 40 }), {
          minLength: 2,
          maxLength: 6,
        }),
        fc.array(fc.integer({ min: 1, max: 16 }), {
          minLength: 1,
          maxLength: 10,
        }),
        (parts, chunkSizes) => {
          const sock = new MemoryDuplex();
          const receivedBinary: Buffer[] = [];
          let closedCode: number | undefined;
          const conn = acceptWebSocket(
            makeWsUpgradeReq(),
            sock,
            Buffer.alloc(0),
            {
              onBinary: (buf) => receivedBinary.push(buf),
              onClose: (code) => {
                closedCode = code;
              },
            },
          );
          expect(conn).not.toBeNull();

          const wireFrames: Buffer[] = [];
          for (let i = 0; i < parts.length; i += 1) {
            const isFirst = i === 0;
            const isLast = i === parts.length - 1;
            wireFrames.push(
              encodeClientWsFrame({
                fin: isLast,
                opcode: isFirst ? WsOpcode.BINARY : WsOpcode.CONTINUATION,
                payload: Buffer.from(parts[i]!),
              }),
            );
            if (!isLast) {
              wireFrames.push(
                encodeClientWsFrame({
                  fin: true,
                  opcode: WsOpcode.PING,
                  payload: Buffer.from("hi"),
                }),
              );
            }
          }
          const stream = Buffer.concat(wireFrames);
          let off = 0;
          let idx = 0;
          while (off < stream.length) {
            const sz = chunkSizes[idx % chunkSizes.length]!;
            idx += 1;
            sock.pushIncoming(stream.subarray(off, off + sz));
            off += sz;
          }

          const expected = Buffer.concat(parts.map((p) => Buffer.from(p)));
          expect(receivedBinary).toHaveLength(1);
          expect(Buffer.compare(receivedBinary[0]!, expected)).toBe(0);
          expect(closedCode).toBeUndefined();
          // Verify PONG frames were emitted for each PING.
          const written = Buffer.concat(sock.written);
          expect(
            written.includes(
              encodeServerWsFrame(WsOpcode.PONG, Buffer.from("hi")),
            ),
          ).toBe(true);
          conn?.close();
        },
      ),
      { numRuns: 50 },
    );

    // Protocol violations: non-zero RSV, unmasked, MSB-set 64-bit length, >125-byte or fragmented control, invalid UTF-8.
    const violationArb = fc.constantFrom(
      {
        name: "rsv",
        frame: encodeClientWsFrame({
          rsv: 1,
          opcode: WsOpcode.TEXT,
          payload: Buffer.from("a"),
        }),
        expectedCode: 1002,
      },
      {
        name: "unmasked",
        frame: encodeClientWsFrame({
          masked: false,
          opcode: WsOpcode.TEXT,
          payload: Buffer.from("a"),
        }),
        expectedCode: 1002,
      },
      {
        name: "msb64",
        frame: encodeClientWsFrame({
          force64BitMsb: true,
          opcode: WsOpcode.BINARY,
          payload: Buffer.from("a"),
        }),
        expectedCode: 1002,
      },
      {
        name: "frag-ping",
        frame: encodeClientWsFrame({
          fin: false,
          opcode: WsOpcode.PING,
          payload: Buffer.from("a"),
        }),
        expectedCode: 1002,
      },
      {
        name: "oversize-ping",
        frame: encodeClientWsFrame({
          fin: true,
          opcode: WsOpcode.PING,
          payload: Buffer.alloc(126, 0x41),
        }),
        expectedCode: 1002,
      },
      {
        name: "invalid-utf8",
        frame: encodeClientWsFrame({
          fin: true,
          opcode: WsOpcode.TEXT,
          payload: Buffer.from([0xff, 0xfe, 0xfd]),
        }),
        expectedCode: 1007,
      },
    );

    fc.assert(
      fc.property(violationArb, ({ frame, expectedCode }) => {
        const sock = new MemoryDuplex();
        let closeCode: number | undefined;
        const conn = acceptWebSocket(
          makeWsUpgradeReq(),
          sock,
          Buffer.alloc(0),
          {
            onClose: (c) => {
              closeCode = c;
            },
          },
        );
        expect(conn).not.toBeNull();
        sock.pushIncoming(frame);
        expect(closeCode).toBe(expectedCode);
        expect(conn!.closed).toBe(true);
      }),
      { numRuns: 24 },
    );

    // Close reason UTF-8 truncation never exceeds 123 bytes or splits a multi-byte code point,
    // and sendText/sendBinary/sendPong never throw synchronously on broken sockets.
    fc.assert(
      fc.property(
        fc.integer({ min: 40, max: 100 }),
        fc.constantFrom("\u4f60", "\u{1F680}", "a\u00e9"),
        (repeatCount, unit) => {
          const sock = new MemoryDuplex();
          const conn = acceptWebSocket(
            makeWsUpgradeReq(),
            sock,
            Buffer.alloc(0),
            {},
          );
          expect(conn).not.toBeNull();
          sock.written.length = 0;
          conn!.close(1000, unit.repeat(repeatCount));
          const closeFrame = Buffer.concat(sock.written);
          const payloadLen = closeFrame[1]! & 0x7f;
          expect(payloadLen).toBeLessThanOrEqual(125);
          const reasonBytes = closeFrame.subarray(4, 2 + payloadLen);
          expect(reasonBytes.byteLength).toBeLessThanOrEqual(123);
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
            reasonBytes,
          );
          expect(decoded).not.toContain("\uFFFD");

          // Broken socket never throws synchronously on send methods.
          const brokenSock = new MemoryDuplex();
          const conn2 = acceptWebSocket(
            makeWsUpgradeReq(),
            brokenSock,
            Buffer.alloc(0),
            {},
          );
          expect(conn2).not.toBeNull();
          brokenSock.throwOnWrite = true;
          expect(() => conn2!.sendText("hi")).not.toThrow();
          expect(() => conn2!.sendBinary(Buffer.from("hi"))).not.toThrow();
          expect(() => conn2!.sendPong(Buffer.from("hi"))).not.toThrow();
        },
      ),
      { numRuns: 30 },
    );

    // Over-fragmentation including 0-byte continuation frames triggers 1009 close.
    const fragSock = new MemoryDuplex();
    let fragCloseCode: number | undefined;
    const fragConn = acceptWebSocket(
      makeWsUpgradeReq(),
      fragSock,
      Buffer.alloc(0),
      {
        onClose: (code) => {
          fragCloseCode = code;
        },
      },
    );
    expect(fragConn).not.toBeNull();
    fragSock.pushIncoming(
      encodeClientWsFrame({
        fin: false,
        opcode: WsOpcode.BINARY,
        payload: Buffer.alloc(0),
      }),
    );
    const zeroCont = encodeClientWsFrame({
      fin: false,
      opcode: WsOpcode.CONTINUATION,
      payload: Buffer.alloc(0),
    });
    const batch = Buffer.concat(Array.from({ length: 4097 }, () => zeroCont));
    fragSock.pushIncoming(batch);
    expect(fragCloseCode).toBe(1009);
  });
});
