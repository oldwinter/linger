import { createHash, randomBytes } from "node:crypto";
import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CompanionGateway } from "../companion/gateway.js";
import { PairingManager, ensureHostId } from "../companion/pairing.js";
import { silentLog, tempDirectory } from "../test-support.js";
import {
  detectHerdrCore,
  hasExistingHerdrCoreState,
  isValidHerdrCoreSession,
  locateHerdrCoreBinary,
  parseHcVersionOutput,
  probeHerdrCoreFast,
  resolveHerdrCoreSession,
  resolveHerdrCoreSocketPath,
  startHerdrCoreServer,
} from "./detector.js";
import {
  decodeAndValidatePutBase64,
  HerdrCoreLocalBridge,
  isLoopbackHostHeader,
  validatePutFilename,
} from "./local-bridge.js";
import {
  callHerdrCoreRpc,
  decodeCreditPayload,
  decodeFocusPayload,
  decodeResizePayload,
  encodeCreditPayload,
  encodeFocusPayload,
  encodeFrame,
  encodeResizePayload,
  FrameDecoder,
  FrameKind,
  HerdrCoreFramedSession,
  RPC_CHANNEL,
  type HerdrCoreFrame,
  type HerdrCoreTransport,
} from "./protocol.js";
import { acceptWebSocket, isValidWireCloseCode } from "./ws-server.js";

function createInMemoryHerdrCore(options: {
  readonly onRpc?: (method: string, params: Record<string, unknown>) => unknown;
  readonly onClientFrame?: (frame: HerdrCoreFrame) => void;
}) {
  let serverWritable: PassThrough | null = null;
  const receivedFrames: HerdrCoreFrame[] = [];
  const rpcCalls: {
    readonly method: string;
    readonly params: Record<string, unknown>;
  }[] = [];

  const connectTransport = async (): Promise<HerdrCoreTransport> => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    serverWritable = serverToClient;

    let framed = false;
    let lineBuf = "";
    const decoder = new FrameDecoder();

    const handleRpc = (req: {
      readonly id?: number;
      readonly method: string;
      readonly params?: Record<string, unknown>;
    }): { readonly framedSwitch?: boolean; readonly response: unknown } => {
      const params = req.params ?? {};
      rpcCalls.push({ method: req.method, params });
      if (req.method === "hello") {
        const wantFramed = params.framed === true;
        return {
          framedSwitch: wantFramed,
          response: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              generation: 1,
              framed: wantFramed,
              version: "0.1.21",
              core: { id: "core-test-1", name: "test-host" },
            },
          },
        };
      }
      const custom = options.onRpc?.(req.method, params);
      if (custom !== undefined) {
        return {
          response: {
            jsonrpc: "2.0",
            id: req.id,
            result: custom,
          },
        };
      }
      return {
        response: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32000,
            message: "not_found",
            data: { kind: "not_found" },
          },
        },
      };
    };

    clientToServer.on("data", (chunk: Buffer) => {
      if (!framed) {
        lineBuf += chunk.toString("utf8");
        const nl = lineBuf.indexOf("\n");
        if (nl === -1) return;
        const line = lineBuf.slice(0, nl);
        const rest = Buffer.from(lineBuf.slice(nl + 1), "utf8");
        lineBuf = "";
        const req = JSON.parse(line) as {
          readonly id?: number;
          readonly method: string;
          readonly params?: Record<string, unknown>;
        };
        const out = handleRpc(req);
        serverToClient.write(`${JSON.stringify(out.response)}\n`);
        if (out.framedSwitch) {
          framed = true;
          if (rest.length > 0) {
            clientToServer.emit("data", rest);
          }
        }
        return;
      }

      for (const frame of decoder.push(chunk)) {
        if (frame.channel === RPC_CHANNEL && frame.kind === FrameKind.DATA) {
          const req = JSON.parse(frame.payload.toString("utf8")) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: Record<string, unknown>;
          };
          const out = handleRpc(req);
          serverToClient.write(
            encodeFrame(
              RPC_CHANNEL,
              FrameKind.DATA,
              Buffer.from(JSON.stringify(out.response), "utf8"),
            ),
          );
        } else {
          receivedFrames.push(frame);
          options.onClientFrame?.(frame);
        }
      }
    });

    return {
      readable: serverToClient,
      writable: clientToServer,
      close: () => {
        clientToServer.end();
        serverToClient.end();
      },
    };
  };

  return {
    connectTransport,
    rpcCalls,
    receivedFrames,
    pushServerFrame: (channel: number, kind: number, payload?: Buffer) => {
      serverWritable?.write(encodeFrame(channel, kind, payload));
    },
  };
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(out, headerLen);
  for (let i = 0; i < len; i += 1) {
    out[headerLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

interface RawWsClient {
  readonly messages: {
    readonly kind: "text" | "binary";
    readonly data: Buffer;
  }[];
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  waitForMessage(
    predicate: (msg: {
      readonly kind: "text" | "binary";
      readonly data: Buffer;
    }) => boolean,
    timeoutMs?: number,
  ): Promise<{ readonly kind: "text" | "binary"; readonly data: Buffer }>;
  close(): void;
}

async function openRawWsClient(options: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<RawWsClient> {
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  const socket = net.createConnection({
    host: "127.0.0.1",
    port: options.port,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const extraHeaders = Object.entries(options.headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n");
  socket.write(
    [
      `GET ${options.path} HTTP/1.1`,
      `Host: 127.0.0.1:${options.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      ...(extraHeaders ? [extraHeaders] : []),
      "",
      "",
    ].join("\r\n"),
  );

  const messages: {
    readonly kind: "text" | "binary";
    readonly data: Buffer;
  }[] = [];
  const waiters: (() => void)[] = [];
  let handshakeDone = false;
  let rawBuf = Buffer.alloc(0);

  const parseFrames = (): void => {
    while (rawBuf.length >= 2) {
      const opcode = rawBuf[0]! & 0x0f;
      let len = rawBuf[1]! & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (rawBuf.length < 4) return;
        len = rawBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (rawBuf.length < 10) return;
        len = Number(rawBuf.readBigUInt64BE(2));
        offset = 10;
      }
      if (rawBuf.length < offset + len) return;
      const payload = Buffer.from(rawBuf.subarray(offset, offset + len));
      rawBuf = rawBuf.subarray(offset + len);
      if (opcode === 0x1) {
        messages.push({ kind: "text", data: payload });
        for (const wake of waiters.splice(0)) wake();
      } else if (opcode === 0x2) {
        messages.push({ kind: "binary", data: payload });
        for (const wake of waiters.splice(0)) wake();
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const idx = rawBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = rawBuf.subarray(0, idx).toString("utf8");
        rawBuf = rawBuf.subarray(idx + 4);
        if (
          !headerText.startsWith("HTTP/1.1 101") ||
          !headerText.includes(expectedAccept)
        ) {
          reject(new Error(`WS handshake rejected: ${headerText}`));
          return;
        }
        handshakeDone = true;
        resolve();
        parseFrames();
        return;
      }
      parseFrames();
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });

  return {
    messages,
    sendText(text: string) {
      socket.write(encodeClientWsFrame(0x1, Buffer.from(text, "utf8")));
    },
    sendBinary(data: Buffer) {
      socket.write(encodeClientWsFrame(0x2, data));
    },
    async waitForMessage(predicate, timeoutMs = 3_000) {
      const existing = messages.find(predicate);
      if (existing) return existing;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS message")),
          timeoutMs,
        );
        const check = (): void => {
          const found = messages.find(predicate);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
    },
    close() {
      socket.destroy();
    },
  };
}

describe("herdr-core detector", () => {
  it("resolves default and overridden sockets across macOS, Linux, and Windows", () => {
    expect(
      resolveHerdrCoreSocketPath({
        platform: "darwin",
        env: {},
        homeDir: "/Users/alice",
      }),
    ).toBe("/Users/alice/.local/state/herdr-core/default/default.sock");

    expect(
      resolveHerdrCoreSocketPath({
        platform: "linux",
        env: { XDG_STATE_HOME: "/var/tmp/xdg", HC_SESSION: "work" },
        homeDir: "/home/alice",
      }),
    ).toBe("/var/tmp/xdg/herdr-core/work/work.sock");

    expect(
      resolveHerdrCoreSocketPath({
        platform: "darwin",
        env: { HC_SOCKET: "/custom/path/core.sock" },
        homeDir: "/Users/alice",
      }),
    ).toBe("/custom/path/core.sock");

    expect(
      resolveHerdrCoreSocketPath({
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
        homeDir: "C:\\Users\\Alice",
      }),
    ).toBe(
      "C:\\Users\\Alice\\AppData\\Local\\herdr-core\\default\\default.sock",
    );
  });

  it("locates macOS Herdr Core.app bundle fallback and parses hc --version", () => {
    const appBin =
      "/Users/alice/.local/share/herdr-core/active/Herdr Core.app/Contents/MacOS/herdr-core";
    const found = locateHerdrCoreBinary({
      platform: "darwin",
      env: { PATH: "/usr/bin" },
      homeDir: "/Users/alice",
      isExecutable: (p) => p === appBin,
    });
    expect(found).toBe(appBin);
    expect(parseHcVersionOutput("hc 0.1.21\n")).toBe("0.1.21");
    expect(parseHcVersionOutput("herdr-core 0.2.0-rc1")).toBe("0.2.0-rc1");
  });

  it("prefers reusing a running shared core and only starts server on explicit request", async () => {
    const sock = "/Users/alice/.local/state/herdr-core/default/default.sock";
    const runCommand = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") return { stdout: "hc 0.1.21\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });

    const detected = await detectHerdrCore({
      platform: "darwin",
      env: { PATH: "/Users/alice/.local/bin" },
      homeDir: "/Users/alice",
      isExecutable: (p) => p === "/Users/alice/.local/bin/hc",
      isSocket: (p) => p === sock,
      runCommand,
    });
    expect(detected.installed).toBe(true);
    expect(detected.running).toBe(true);
    expect(detected.sharedCore).toBe(true);
    expect(detected.version).toBe("0.1.21");

    // startHerdrCoreServer must reuse an already running shared core without calling `server start`.
    const reused = await startHerdrCoreServer({
      platform: "darwin",
      env: { PATH: "/Users/alice/.local/bin" },
      homeDir: "/Users/alice",
      isExecutable: (p) => p === "/Users/alice/.local/bin/hc",
      isSocket: (p) => p === sock,
      runCommand,
    });
    expect(reused.ok).toBe(true);
    expect(runCommand.mock.calls.some(([, args]) => args[0] === "server")).toBe(
      false,
    );

    // When stopped, explicit start invokes `hc server start`.
    let started = false;
    const startMock = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") return { stdout: "hc 0.1.21\n", stderr: "" };
      if (args[0] === "server" && args[1] === "start") {
        started = true;
      }
      return { stdout: "", stderr: "" };
    });
    const startedResult = await startHerdrCoreServer({
      platform: "darwin",
      env: { PATH: "/Users/alice/.local/bin" },
      homeDir: "/Users/alice",
      isExecutable: (p) => p === "/Users/alice/.local/bin/hc",
      isSocket: (p) => started && p === sock,
      runCommand: startMock,
    });
    expect(startedResult.ok).toBe(true);
    expect(startedResult.detection.running).toBe(true);
    expect(
      startMock.mock.calls.some(
        ([, args]) => args[0] === "server" && args[1] === "start",
      ),
    ).toBe(true);
  });

  it("never invokes `hc server status --json` on an uninitialized state directory", async () => {
    const winBin = "C:\\Users\\alice\\AppData\\Local\\herdr-core\\hc.exe";
    const winStateDir = "C:\\Users\\alice\\AppData\\Local\\herdr-core\\default";
    const winPidFile = `${winStateDir}\\default.pid`;

    const emptyRun = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") return { stdout: "hc 0.1.21\n", stderr: "" };
      return { stdout: '{"pid":9999}', stderr: "" };
    });

    expect(
      hasExistingHerdrCoreState({
        socketPath: `${winStateDir}\\default.sock`,
        session: "default",
        platform: "win32",
        exists: () => false,
      }),
    ).toBe(false);

    // Windows with empty state directory: only `--version` is called; never `server status`.
    const winEmpty = await detectHerdrCore({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      homeDir: "C:\\Users\\alice",
      isExecutable: (p) => p === winBin,
      exists: () => false,
      runCommand: emptyRun,
    });
    expect(winEmpty.installed).toBe(true);
    expect(winEmpty.running).toBe(false);
    expect(winEmpty.version).toBe("0.1.21");
    expect(emptyRun.mock.calls.map(([, args]) => args)).toEqual([
      ["--version"],
    ]);

    // Windows with an existing state file (e.g. default.pid): probing `server status --json` is allowed.
    const winWithStateRun = vi.fn(
      async (_file: string, args: readonly string[]) => {
        if (args[0] === "--version")
          return { stdout: "hc 0.1.21\n", stderr: "" };
        if (args[0] === "server" && args[1] === "status") {
          return { stdout: '{"pid":4242}\n', stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    );
    const winRunning = await detectHerdrCore({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      homeDir: "C:\\Users\\alice",
      isExecutable: (p) => p === winBin,
      exists: (p) => p === winPidFile,
      runCommand: winWithStateRun,
    });
    expect(winRunning.running).toBe(true);
    expect(winWithStateRun.mock.calls.map(([, args]) => args)).toEqual([
      ["--version"],
      ["server", "status", "--json"],
    ]);

    // POSIX with missing socket: never invokes `server status --json`.
    const posixRun = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") return { stdout: "hc 0.1.21\n", stderr: "" };
      return { stdout: '{"pid":9999}', stderr: "" };
    });
    const posixEmpty = await detectHerdrCore({
      platform: "darwin",
      env: { PATH: "/Users/alice/.local/bin" },
      homeDir: "/Users/alice",
      isExecutable: (p) => p === "/Users/alice/.local/bin/hc",
      isSocket: () => false,
      exists: () => true,
      runCommand: posixRun,
    });
    expect(posixEmpty.running).toBe(false);
    expect(posixRun.mock.calls.map(([, args]) => args)).toEqual([
      ["--version"],
    ]);
  });
});

describe("herdr-core binary framing protocol", () => {
  it("encodes and decodes fragmented 9-byte LE frames, credit, resize, and focus payloads", () => {
    const f1 = encodeFrame(0, FrameKind.DATA, Buffer.from('{"id":1}', "utf8"));
    const f2 = encodeFrame(3, FrameKind.CREDIT, encodeCreditPayload(512));
    const f3 = encodeFrame(3, FrameKind.RESIZE, encodeResizePayload(120, 40));
    const f4 = encodeFrame(3, FrameKind.FOCUS, encodeFocusPayload(true));

    // Verify exact 9-byte little-endian header wire layout:
    // bytes 0..3 channel (u32 LE), byte 4 kind (u8), bytes 5..8 length (u32 LE).
    expect(f2.subarray(0, 9)).toEqual(
      Buffer.from([0x03, 0x00, 0x00, 0x00, 0x01, 0x04, 0x00, 0x00, 0x00]),
    );
    expect(f4.subarray(0, 10)).toEqual(
      Buffer.from([0x03, 0x00, 0x00, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00, 0x01]),
    );

    const stream = Buffer.concat([f1, f2, f3, f4]);

    const decoder = new FrameDecoder();
    const out: HerdrCoreFrame[] = [];
    // Feed in tiny odd-sized slices to prove streaming reassembly works.
    for (let i = 0; i < stream.length; i += 3) {
      out.push(...decoder.push(stream.subarray(i, i + 3)));
    }
    expect(out).toHaveLength(4);
    expect(out[0]!.channel).toBe(0);
    expect(out[0]!.kind).toBe(FrameKind.DATA);
    expect(out[0]!.payload.toString("utf8")).toBe('{"id":1}');
    expect(out[1]!.channel).toBe(3);
    expect(out[1]!.kind).toBe(FrameKind.CREDIT);
    expect(decodeCreditPayload(out[1]!.payload)).toBe(512);
    expect(out[2]!.channel).toBe(3);
    expect(out[2]!.kind).toBe(FrameKind.RESIZE);
    expect(decodeResizePayload(out[2]!.payload)).toEqual({
      cols: 120,
      rows: 40,
    });
    expect(out[3]!.channel).toBe(3);
    expect(out[3]!.kind).toBe(FrameKind.FOCUS);
    expect(decodeFocusPayload(out[3]!.payload)).toBe(true);
    expect(decodeFocusPayload(encodeFocusPayload(false))).toBe(false);
  });

  it("performs hello(framed: true) handshake and multiplexes RPC + stream frames", async () => {
    const frames: HerdrCoreFrame[] = [];
    const mock = createInMemoryHerdrCore({
      onRpc: (method) => {
        if (method === "terminal.attach") {
          return {
            channel: 7,
            terminal: { address: "t1", cols: 90, rows: 30, state: "live" },
            resize_notifications: true,
            automatic_input: true,
          };
        }
        return undefined;
      },
    });
    const { session, hello } = await HerdrCoreFramedSession.connect(
      { connectTransport: mock.connectTransport },
      { onFrame: (frame) => frames.push(frame) },
    );
    expect(hello.framed).toBe(true);
    const attached = await session.call<{ readonly channel: number }>(
      "terminal.attach",
      { terminal: "t1", cols: 90, rows: 30, observe: true },
    );
    expect(attached.channel).toBe(7);

    mock.pushServerFrame(7, FrameKind.DATA, Buffer.from("hello-pty", "utf8"));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]!.payload.toString("utf8")).toBe("hello-pty");
    session.close();
  });
});

describe("HerdrCoreLocalBridge HTTP, put limits, observe enforcement, and Companion Gateway", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const stop of cleanups.splice(0).reverse()) {
      await stop();
    }
  });

  it("validates terminal.put filenames and enforces max byte limits", () => {
    expect(validatePutFilename("screenshot.png")).toBe("screenshot.png");
    expect(validatePutFilename("../etc/passwd")).toBeNull();
    expect(validatePutFilename("dir/file.txt")).toBeNull();
    expect(validatePutFilename("")).toBeNull();

    const ok = decodeAndValidatePutBase64(
      Buffer.from("hello world").toString("base64"),
      64,
    );
    expect(ok).toEqual({
      ok: true,
      bytes: 11,
      normalized: Buffer.from("hello world").toString("base64"),
    });

    const tooLarge = decodeAndValidatePutBase64(
      Buffer.alloc(200, 0x41).toString("base64"),
      64,
    );
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.code).toBe("PAYLOAD_TOO_LARGE");
    }
  });

  it("serves authenticated REST APIs, enforces put limit, and enforces WS observe/take-over", async () => {
    let nextChannel = 1;
    let docValue: unknown = { spaces: [{ id: "sp-1", name: "Main" }] };
    let docVersion = 2;

    const mock = createInMemoryHerdrCore({
      onRpc: (method, params) => {
        switch (method) {
          case "server.status":
            return {
              core: { id: "core-1", name: "workstation" },
              version: "0.1.21",
              pid: 4242,
              uptime_ms: 99_000,
              live: 2,
              finished: 1,
            };
          case "terminal.list":
            return {
              terminals: [
                {
                  address: "t1",
                  name: "reviewer",
                  state: "live",
                  cwd: "/repo",
                  argv: ["claude"],
                  labels: { "linger.room": "room-1", "herdr.space": "sp-1" },
                  cols: 120,
                  rows: 40,
                  created_ms: 1000,
                  status: { state: "blocked", msg: "Approve edit?" },
                },
                {
                  address: "vps/t2",
                  name: "builder",
                  state: "live",
                  cwd: "/srv/app",
                  argv: ["cargo", "test"],
                  labels: { "linger.room": "room-2" },
                  cols: 120,
                  rows: 40,
                  created_ms: 2000,
                  status: { state: "working", msg: "Compiling", progress: 42 },
                },
              ],
              hidden_finished: 1,
              machines: [
                { name: "vps", host: "vps.local", state: "connected" },
              ],
            };
          case "terminal.read":
            return {
              text: "line 1\nline 2",
              complete: true,
              how: "screen",
              why: null,
            };
          case "terminal.put":
            return { path: `/tmp/herdr/${String(params.name)}` };
          case "doc.get":
            return { value: docValue, version: docVersion };
          case "doc.set":
            docValue = params.value;
            docVersion += 1;
            return { version: docVersion };
          case "terminal.attach":
            return {
              channel: nextChannel++,
              terminal: {
                address: String(params.terminal),
                cols: Number(params.cols),
                rows: Number(params.rows),
                state: "live",
                cwd: "/repo",
                argv: ["sh"],
                labels: {},
                created_ms: 1000,
              },
              resize_notifications: true,
              automatic_input: true,
            };
          default:
            return { ok: true };
        }
      },
    });

    const bridge = new HerdrCoreLocalBridge({
      maxPutBytes: 32,
      getAllowedOrigin: () => "http://127.0.0.1:3000",
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const token = bridge.token();

    // Unauthenticated rejected.
    const unauth = await fetch(`http://127.0.0.1:${port}/herdr-core/status`);
    expect(unauth.status).toBe(401);

    // Foreign browser origin rejected.
    const badOrigin = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          origin: "https://evil.example",
        },
      },
    );
    expect(badOrigin.status).toBe(403);

    // Allowed origin + bearer token returns full aggregated status.
    const statusRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          origin: "http://127.0.0.1:3000",
        },
      },
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      available: true,
      version: "0.1.21",
      core_id: "core-1",
      blocked_count: 1,
      working_count: 1,
      live_count: 2,
    });

    // Filtering by room_id and machine works.
    const roomTerms = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminals?room_id=room-1`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const roomPayload = (await roomTerms.json()) as {
      readonly terminals: readonly { readonly address: string }[];
    };
    expect(roomPayload.terminals.map((t) => t.address)).toEqual(["t1"]);

    // Put size limit enforced (413 when > 32 bytes).
    const oversizePut = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/put`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          address: "t1",
          name: "big.bin",
          data_base64: Buffer.alloc(64, 0x42).toString("base64"),
        }),
      },
    );
    expect(oversizePut.status).toBe(413);

    // Valid put succeeds.
    const okPut = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/put`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          address: "t1",
          name: "note.txt",
          data_base64: Buffer.from("hi").toString("base64"),
        }),
      },
    );
    expect(okPut.status).toBe(200);
    expect(await okPut.json()).toEqual({
      path: "/tmp/herdr/note.txt",
      name: "note.txt",
      bytes: 2,
    });

    // Docs GET + PUT work.
    const docGet = await fetch(
      `http://127.0.0.1:${port}/herdr-core/docs/herdr-app`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(await docGet.json()).toEqual({
      value: { spaces: [{ id: "sp-1", name: "Main" }] },
      version: 2,
    });

    // Interactive WS attach: defaults to observe=true and blocks binary input & resize.
    const ws = await openRawWsClient({
      port,
      path: `/herdr-core/attach?address=t1&cols=100&rows=30&observe=true&token=${encodeURIComponent(token)}`,
    });
    cleanups.push(async () => ws.close());

    const attachedMsg = await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes('"attached"'),
    );
    expect(JSON.parse(attachedMsg.data.toString("utf8"))).toMatchObject({
      type: "attached",
      observe: true,
    });

    // Server PTY output streams as binary WS frame AND triggers automatic CREDIT frame back to core.
    mock.pushServerFrame(1, FrameKind.DATA, Buffer.from("PROMPT> ", "utf8"));
    const ptyOut = await ws.waitForMessage((m) => m.kind === "binary");
    expect(ptyOut.data.toString("utf8")).toBe("PROMPT> ");
    await vi.waitFor(() =>
      expect(
        mock.receivedFrames.some(
          (f) =>
            f.channel === 1 &&
            f.kind === FrameKind.CREDIT &&
            decodeCreditPayload(f.payload) === 8,
        ),
      ).toBe(true),
    );

    // Core RESIZE notification forwards as JSON text frame.
    mock.pushServerFrame(1, FrameKind.RESIZE, encodeResizePayload(140, 44));
    const resizeNotif = await ws.waitForMessage(
      (m) => m.kind === "text" && m.data.toString("utf8").includes('"resize"'),
    );
    expect(JSON.parse(resizeNotif.data.toString("utf8"))).toEqual({
      type: "resize",
      cols: 140,
      rows: 44,
    });

    // Binary input while observing is BLOCKED and emits OBSERVE_ONLY error.
    ws.sendBinary(Buffer.from("rm -rf /\n", "utf8"));
    const blockedErr = await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes("OBSERVE_ONLY"),
    );
    expect(JSON.parse(blockedErr.data.toString("utf8"))).toMatchObject({
      type: "error",
      code: "OBSERVE_ONLY",
    });
    expect(mock.receivedFrames.some((f) => f.kind === FrameKind.DATA)).toBe(
      false,
    );

    // Take Over switches to observe=false on a new attach channel (resumed: true).
    ws.sendText(
      JSON.stringify({ type: "mode", observe: false, cols: 110, rows: 35 }),
    );
    const takenOver = await ws.waitForMessage(
      (m) =>
        m.kind === "text" &&
        m.data.toString("utf8").includes('"observe":false'),
    );
    expect(JSON.parse(takenOver.data.toString("utf8"))).toMatchObject({
      type: "attached",
      observe: false,
      cols: 110,
      rows: 35,
    });

    // Now binary input & resize forward directly to core on channel 2.
    ws.sendBinary(Buffer.from("ls\n", "utf8"));
    ws.sendText(JSON.stringify({ type: "resize", cols: 132, rows: 42 }));
    await vi.waitFor(() => {
      expect(
        mock.receivedFrames.some(
          (f) =>
            f.channel === 2 &&
            f.kind === FrameKind.DATA &&
            f.payload.toString("utf8") === "ls\n",
        ),
      ).toBe(true);
      expect(
        mock.receivedFrames.some(
          (f) =>
            f.channel === 2 &&
            f.kind === FrameKind.RESIZE &&
            decodeResizePayload(f.payload)?.cols === 132,
        ),
      ).toBe(true);
    });

    // Ping/pong and WS put size limit check.
    ws.sendText(JSON.stringify({ type: "ping" }));
    const pong = await ws.waitForMessage(
      (m) => m.kind === "text" && m.data.toString("utf8").includes('"pong"'),
    );
    expect(JSON.parse(pong.data.toString("utf8"))).toEqual({ type: "pong" });

    ws.sendText(
      JSON.stringify({
        type: "put",
        name: "huge.bin",
        data_base64: Buffer.alloc(64, 0x43).toString("base64"),
      }),
    );
    const putErr = await ws.waitForMessage(
      (m) =>
        m.kind === "text" &&
        m.data.toString("utf8").includes("PAYLOAD_TOO_LARGE"),
    );
    expect(JSON.parse(putErr.data.toString("utf8"))).toMatchObject({
      type: "error",
      code: "PAYLOAD_TOO_LARGE",
    });
  });

  it("enforces hc v0.1.21 terminal.send if=blocked pre-check via terminal.get and strips if before RPC", async () => {
    const terminalsByAddr = new Map<string, Record<string, unknown>>([
      [
        "t-blocked",
        {
          address: "t-blocked",
          state: "live",
          cwd: "/repo",
          argv: ["claude"],
          labels: {},
          cols: 100,
          rows: 30,
          created_ms: 1000,
          turn: 2,
          status: { state: "blocked", kind: "permission", msg: "Run tests?" },
        },
      ],
      [
        "t-working",
        {
          address: "t-working",
          state: "live",
          cwd: "/repo",
          argv: ["claude"],
          labels: {},
          cols: 100,
          rows: 30,
          created_ms: 1001,
          status: { state: "working", msg: "Building" },
        },
      ],
      [
        "t-finished",
        {
          address: "t-finished",
          state: "finished",
          cwd: "/repo",
          argv: ["claude"],
          labels: {},
          cols: 100,
          rows: 30,
          created_ms: 1002,
          status: null,
        },
      ],
    ]);

    const mock = createInMemoryHerdrCore({
      onRpc: (method, params) => {
        if (method === "terminal.get") {
          return terminalsByAddr.get(String(params.terminal));
        }
        if (method === "terminal.send") {
          // Mirror real herdr-core v0.1.21 validation: only idle | working allowed in `if`.
          if (
            params.if !== undefined &&
            params.if !== "idle" &&
            params.if !== "working"
          ) {
            throw new Error(
              `unexpected invalid_params if=${JSON.stringify(params.if)}`,
            );
          }
          return { turn: 3, started: true, status: "working" };
        }
        return undefined;
      },
    });

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = {
      authorization: `Bearer ${bridge.token()}`,
      "content-type": "application/json",
    };

    // 1. Live + blocked with { if: "blocked", turn: 2, force: true } verifies via terminal.get,
    //    then calls terminal.send WITHOUT `if` and WITH `force: true`.
    const blockedOk = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/send`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t-blocked",
          text: "yes",
          if: "blocked",
          turn: 2,
          force: true,
        }),
      },
    );
    expect(blockedOk.status).toBe(200);
    expect(await blockedOk.json()).toEqual({
      turn: 3,
      started: true,
      status: "working",
    });
    expect(mock.rpcCalls).toEqual([
      { method: "terminal.get", params: { terminal: "t-blocked" } },
      {
        method: "terminal.send",
        params: { terminal: "t-blocked", text: "yes", force: true },
      },
    ]);

    // 1b. Stale turn with if: "blocked" rejects with 409 CONFLICT without calling terminal.send.
    mock.rpcCalls.length = 0;
    const staleTurnRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/send`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t-blocked",
          text: "yes",
          if: "blocked",
          turn: 99,
          force: true,
        }),
      },
    );
    expect(staleTurnRes.status).toBe(409);
    expect(mock.rpcCalls).toEqual([
      { method: "terminal.get", params: { terminal: "t-blocked" } },
    ]);

    // 2. Live + working with if: "blocked" rejects with 409 CONFLICT without calling terminal.send.
    mock.rpcCalls.length = 0;
    const mismatchRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/send`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t-working",
          text: "yes",
          if: "blocked",
          force: true,
        }),
      },
    );
    expect(mismatchRes.status).toBe(409);
    expect(mock.rpcCalls).toEqual([
      { method: "terminal.get", params: { terminal: "t-working" } },
    ]);

    // 3. Finished terminal with if: "blocked" rejects with 410 FINISHED without calling terminal.send.
    mock.rpcCalls.length = 0;
    const finishedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/send`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t-finished",
          text: "yes",
          if: "blocked",
          force: true,
        }),
      },
    );
    expect(finishedRes.status).toBe(410);
    expect(mock.rpcCalls).toEqual([
      { method: "terminal.get", params: { terminal: "t-finished" } },
    ]);

    // 4. Native if: "idle" passes straight through to herdr-core terminal.send without extra get.
    mock.rpcCalls.length = 0;
    const idleOk = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/send`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t-working",
          text: "next step",
          if: "idle",
        }),
      },
    );
    expect(idleOk.status).toBe(200);
    expect(mock.rpcCalls).toEqual([
      {
        method: "terminal.send",
        params: { terminal: "t-working", text: "next step", if: "idle" },
      },
    ]);
  });

  it("exposes local herdr-core HTTP and WS attach through CompanionGateway for paired LAN devices", async () => {
    const dir = tempDirectory();
    const hostId = ensureHostId(dir);
    const pairing = new PairingManager({
      directory: dir,
      hostId,
      getHostName: () => "Studio Mac",
      getTlsFingerprint: () => "",
      getTenantId: () => "t-1",
      mintDeviceSession: async () => ({
        sessionCookie: "sess-1",
        sessionMode: "dedicated",
        tenantId: "t-1",
      }),
      logoutDedicatedSession: async () => {},
      log: silentLog,
    });
    const activePairing = pairing.openPairingWindow();
    const paired = await pairing.pair({
      pin: activePairing.pin,
      device_name: "Phone",
      platform: "ios",
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    const mock = createInMemoryHerdrCore({
      onRpc: (method) => {
        if (method === "server.status") {
          return {
            core: { id: "lan-core", name: "studio" },
            version: "0.1.21",
            pid: 99,
            uptime_ms: 5000,
            terminals: { live: 1, finished: 0 },
          };
        }
        if (method === "terminal.list") {
          return { terminals: [], machines: [] };
        }
        if (method === "terminal.attach") {
          return {
            channel: 1,
            terminal: { address: "t1", cols: 80, rows: 24, state: "live" },
          };
        }
        return undefined;
      },
    });

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Studio Mac",
      desktopVersion: "0.16.20",
      getTeamHubBaseUrl: () => undefined,
      getDocumentRuntimeUrl: () => undefined,
      getHerdrCoreBridge: () => bridge,
      getStatusSnapshot: () => ({
        computer_id: "comp-1",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      log: silentLog,
    });
    const gwPort = await gateway.start();
    cleanups.push(() => gateway.stop());

    // Unauthenticated rejected.
    const denied = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: gwPort,
          path: "/companion/v1/herdr-core/status",
          method: "GET",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(denied).toBe(401);

    // Paired bearer token succeeds.
    const statusBody = await new Promise<{
      readonly status: number;
      readonly body: string;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: gwPort,
          path: "/companion/v1/herdr-core/status",
          method: "GET",
          headers: {
            authorization: `Bearer ${paired.payload.token}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(statusBody.status).toBe(200);
    expect(JSON.parse(statusBody.body)).toMatchObject({
      available: true,
      core_id: "lan-core",
    });

    // Paired LAN WebSocket attach succeeds.
    const ws = await openRawWsClient({
      port: gwPort,
      path: "/companion/v1/herdr-core/attach?address=t1&observe=true",
      headers: {
        Authorization: `Bearer ${paired.payload.token}`,
      },
    });
    cleanups.push(async () => ws.close());
    const attached = await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes('"attached"'),
    );
    expect(JSON.parse(attached.data.toString("utf8"))).toMatchObject({
      type: "attached",
      observe: true,
    });
  });

  it("buffers and replays initial PTY DATA frames coalesced with the terminal.attach RPC reply", async () => {
    const receivedFrames: HerdrCoreFrame[] = [];
    const connectTransport = async (): Promise<HerdrCoreTransport> => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      let framed = false;
      let lineBuf = "";
      const decoder = new FrameDecoder();

      clientToServer.on("data", (chunk: Buffer) => {
        if (!framed) {
          lineBuf += chunk.toString("utf8");
          const nl = lineBuf.indexOf("\n");
          if (nl === -1) return;
          const req = JSON.parse(lineBuf.slice(0, nl)) as {
            readonly id: number;
          };
          lineBuf = "";
          serverToClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { generation: 1, framed: true, version: "0.1.21" },
            })}\n`,
          );
          framed = true;
          return;
        }
        for (const frame of decoder.push(chunk)) {
          if (frame.channel === RPC_CHANNEL && frame.kind === FrameKind.DATA) {
            const req = JSON.parse(frame.payload.toString("utf8")) as {
              readonly id: number;
              readonly method: string;
            };
            if (req.method === "terminal.attach") {
              // Emit channel-0 RPC reply and channel-1 initial paint in a SINGLE
              // socket chunk to exercise the coalesced-frame buffering path.
              const rpcReply = encodeFrame(
                RPC_CHANNEL,
                FrameKind.DATA,
                Buffer.from(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: {
                      channel: 5,
                      terminal: {
                        address: "t1",
                        cols: 80,
                        rows: 24,
                        state: "live",
                        cwd: "/",
                        argv: ["sh"],
                        labels: {},
                        created_ms: 1000,
                      },
                      resize_notifications: true,
                      automatic_input: true,
                    },
                  }),
                  "utf8",
                ),
              );
              const initialPaint = encodeFrame(
                5,
                FrameKind.DATA,
                Buffer.from("COALESCED_PAINT", "utf8"),
              );
              serverToClient.write(Buffer.concat([rpcReply, initialPaint]));
            }
          } else {
            receivedFrames.push(frame);
          }
        }
      });

      return {
        readable: serverToClient,
        writable: clientToServer,
        close: () => {
          clientToServer.end();
          serverToClient.end();
        },
      };
    };

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    const ws = await openRawWsClient({
      port,
      path: `/herdr-core/attach?address=t1&cols=80&rows=24&observe=true&token=${encodeURIComponent(bridge.token())}`,
    });
    cleanups.push(async () => ws.close());

    const attached = await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes('"attached"'),
    );
    const paint = await ws.waitForMessage((m) => m.kind === "binary");
    expect(ws.messages.indexOf(attached)).toBeLessThan(
      ws.messages.indexOf(paint),
    );
    expect(paint.data.toString("utf8")).toBe("COALESCED_PAINT");
    await vi.waitFor(() =>
      expect(
        receivedFrames.some(
          (f) =>
            f.channel === 5 &&
            f.kind === FrameKind.CREDIT &&
            decodeCreditPayload(f.payload) === "COALESCED_PAINT".length,
        ),
      ).toBe(true),
    );
  });

  it("normalizes null label removals to empty strings and parses COLSxROWS terminal sizes for hc v0.1.21", async () => {
    const mock = createInMemoryHerdrCore({
      onRpc: (_method, params) => ({ ok: true, params }),
    });
    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = {
      authorization: `Bearer ${bridge.token()}`,
      "content-type": "application/json",
    };

    const labelRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/label`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          labels: { "herdr.space": "sp-1", "herdr.tab": null },
        }),
      },
    );
    expect(labelRes.status).toBe(200);
    expect(mock.rpcCalls[0]).toEqual({
      method: "terminal.label",
      params: {
        terminal: "t1",
        labels: { "herdr.space": "sp-1", "herdr.tab": "" },
      },
    });

    mock.rpcCalls.length = 0;
    const createRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminals`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          argv: ["/bin/sh"],
          size: "120x36",
        }),
      },
    );
    expect(createRes.status).toBe(200);
    expect(mock.rpcCalls[0]).toEqual({
      method: "terminal.run",
      params: {
        argv: ["/bin/sh"],
        size: { cols: 120, rows: 36 },
      },
    });
  });

  it("blocks WS put in observe mode, rejects concurrent mode switches, enforces maxSessions, and handles malformed URLs", async () => {
    let nextChannel = 1;
    let releaseSecondAttach: (() => void) | undefined;
    const secondAttachHold = new Promise<void>((resolve) => {
      releaseSecondAttach = resolve;
    });

    const connectSlowAttachTransport =
      async (): Promise<HerdrCoreTransport> => {
        const clientToServer = new PassThrough();
        const serverToClient = new PassThrough();
        let framed = false;
        let lineBuf = "";
        const decoder = new FrameDecoder();

        clientToServer.on("data", (chunk: Buffer) => {
          if (!framed) {
            lineBuf += chunk.toString("utf8");
            const nl = lineBuf.indexOf("\n");
            if (nl === -1) return;
            const req = JSON.parse(lineBuf.slice(0, nl)) as { id: number };
            lineBuf = "";
            serverToClient.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { generation: 1, framed: true, version: "0.1.21" },
              })}\n`,
            );
            framed = true;
            return;
          }
          for (const frame of decoder.push(chunk)) {
            if (
              frame.channel !== RPC_CHANNEL ||
              frame.kind !== FrameKind.DATA
            ) {
              continue;
            }
            const req = JSON.parse(frame.payload.toString("utf8")) as {
              id: number;
              method: string;
              params?: Record<string, unknown>;
            };
            if (req.method === "terminal.attach") {
              const ch = nextChannel++;
              const sendReply = () => {
                serverToClient.write(
                  encodeFrame(
                    RPC_CHANNEL,
                    FrameKind.DATA,
                    Buffer.from(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: req.id,
                        result: {
                          channel: ch,
                          terminal: {
                            address:
                              typeof req.params?.terminal === "string"
                                ? req.params.terminal
                                : "t1",
                            cols: 100,
                            rows: 30,
                            state: "live",
                            cwd: "/",
                            argv: ["sh"],
                            labels: {},
                            created_ms: 1000,
                          },
                        },
                      }),
                      "utf8",
                    ),
                  ),
                );
              };
              if (ch === 2) {
                void secondAttachHold.then(sendReply);
              } else {
                sendReply();
              }
            }
          }
        });

        return {
          readable: serverToClient,
          writable: clientToServer,
          close: () => {
            clientToServer.end();
            serverToClient.end();
          },
        };
      };

    const bridge = new HerdrCoreLocalBridge({
      maxSessions: 1,
      dialTargetOverride: () => ({
        connectTransport: connectSlowAttachTransport,
      }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const token = bridge.token();

    // Validate control characters are rejected by validatePutFilename.
    expect(validatePutFilename("bad\nname.txt")).toBeNull();
    expect(validatePutFilename("bad\x00name.txt")).toBeNull();

    const ws = await openRawWsClient({
      port,
      path: `/herdr-core/attach?address=t1&observe=true&token=${encodeURIComponent(token)}`,
    });
    cleanups.push(async () => ws.close());
    await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes('"attached"'),
    );

    // 1. WS put while observe=true MUST be rejected with OBSERVE_ONLY.
    ws.sendText(
      JSON.stringify({
        type: "put",
        name: "safe.txt",
        data_base64: Buffer.from("secret").toString("base64"),
      }),
    );
    const observePutErr = await ws.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes("OBSERVE_ONLY"),
    );
    expect(JSON.parse(observePutErr.data.toString("utf8"))).toMatchObject({
      type: "error",
      code: "OBSERVE_ONLY",
    });

    // 2. Second concurrent WS upgrade exceeds maxSessions=1 -> 503 Service Unavailable.
    await expect(
      openRawWsClient({
        port,
        path: `/herdr-core/attach?address=t1&observe=true&token=${encodeURIComponent(token)}`,
      }),
    ).rejects.toThrow("503 Service Unavailable");

    // 3. Concurrent mode switch while first mode switch is still attaching -> MODE_SWITCH_IN_PROGRESS.
    ws.sendText(JSON.stringify({ type: "mode", observe: false }));
    ws.sendText(JSON.stringify({ type: "mode", observe: true }));
    const modeBusyErr = await ws.waitForMessage(
      (m) =>
        m.kind === "text" &&
        m.data.toString("utf8").includes("MODE_SWITCH_IN_PROGRESS"),
    );
    expect(JSON.parse(modeBusyErr.data.toString("utf8"))).toMatchObject({
      type: "error",
      code: "MODE_SWITCH_IN_PROGRESS",
    });
    releaseSecondAttach?.();
    await ws.waitForMessage(
      (m) =>
        m.kind === "text" &&
        m.data.toString("utf8").includes('"observe":false'),
    );

    // 4. Malformed upgrade URL returns 400 Bad Request without crashing bridge.
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port });
      let data = "";
      sock.once("connect", () => {
        sock.write(
          [
            "GET http://[::1 HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.once("end", () => resolve(data));
      sock.once("error", reject);
    });
    expect(rawResp).toContain("400 Bad Request");
  });

  it("hardens detector session/socket validation, UTF-8 chunked RPC decoding, and WebSocket framing", async () => {
    // Session sanitization and relative HC_SOCKET rejection.
    expect(isValidHerdrCoreSession("work_1")).toBe(true);
    expect(isValidHerdrCoreSession("../evil")).toBe(false);
    expect(isValidHerdrCoreSession("--flag")).toBe(false);
    expect(resolveHerdrCoreSession({ HC_SESSION: "../evil" })).toBe("default");
    expect(
      resolveHerdrCoreSocketPath({
        platform: "darwin",
        env: { HC_SOCKET: "relative/core.sock", HC_SESSION: "--flag" },
        homeDir: "/Users/alice",
      }),
    ).toBe("/Users/alice/.local/state/herdr-core/default/default.sock");

    // Multi-byte UTF-8 RPC response split mid-character across chunks decodes cleanly.
    const utf8Text = "hello \u2603 \u00e9 world";
    const chunkedTransport = async (): Promise<HerdrCoreTransport> => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      clientToServer.once("data", () => {
        const raw = Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: utf8Text } })}\n`,
          "utf8",
        );
        // Feed one byte at a time so multi-byte sequences split across chunks.
        for (let i = 0; i < raw.length; i += 1) {
          serverToClient.write(raw.subarray(i, i + 1));
        }
      });
      return {
        readable: serverToClient,
        writable: clientToServer,
        close: () => {
          clientToServer.end();
          serverToClient.end();
        },
      };
    };
    const decoded = await callHerdrCoreRpc<{ readonly text: string }>(
      { connectTransport: chunkedTransport },
      "terminal.read",
      {},
    );
    expect(decoded.text).toBe(utf8Text);

    // WebSocket server rejects CRLF/invalid Sec-WebSocket-Key and non-zero RSV bits.
    const badKeySock = new PassThrough();
    const badKeyOut: Buffer[] = [];
    badKeySock.on("data", (c: Buffer) => badKeyOut.push(c));
    const rejected = acceptWebSocket(
      {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "bad\r\nX-Injected: yes",
          "sec-websocket-version": "13",
        },
      } as unknown as http.IncomingMessage,
      badKeySock,
      Buffer.alloc(0),
      {},
    );
    expect(rejected).toBeNull();
    expect(Buffer.concat(badKeyOut).toString("utf8")).toContain(
      "400 Bad Request",
    );

    const rsvSock = new PassThrough();
    let closedCode = 0;
    const accepted = acceptWebSocket(
      {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          "sec-websocket-version": "13",
        },
      } as unknown as http.IncomingMessage,
      rsvSock,
      Buffer.alloc(0),
      {
        onClose: (code) => {
          closedCode = code;
        },
      },
    );
    expect(accepted).not.toBeNull();
    // Masked frame with RSV1=1 (0x40) must fail protocol with 1002.
    const rsvFrame = Buffer.from([0xc1, 0x80, 0x01, 0x02, 0x03, 0x04]);
    rsvSock.emit("data", rsvFrame);
    expect(closedCode).toBe(1002);
    expect(accepted?.closed).toBe(true);

    // On Unix, symlink socket must be rejected by both detector and RPC dialer.
    if (process.platform !== "win32") {
      const dir = tempDirectory();
      const realSocket = path.join(dir, "real.sock");
      const symlinkSocket = path.join(dir, "link.sock");
      const fakeServer = net.createServer();
      await new Promise<void>((resolve) =>
        fakeServer.listen(realSocket, resolve),
      );
      cleanups.push(
        () => new Promise<void>((resolve) => fakeServer.close(() => resolve())),
      );
      symlinkSync(realSocket, symlinkSocket);

      const detected = await detectHerdrCore({
        platform: process.platform,
        env: { HC_SOCKET: symlinkSocket },
        homeDir: dir,
        isExecutable: () => false,
      });
      expect(detected.running).toBe(false);
      await expect(
        callHerdrCoreRpc({ socketPath: symlinkSocket }, "server.status", {}),
      ).rejects.toThrow("symlink");

      const regularFile = path.join(dir, "reg.sock");
      writeFileSync(regularFile, "not a socket");
      await expect(
        callHerdrCoreRpc({ socketPath: regularFile }, "server.status", {}),
      ).rejects.toThrow("Unix socket");
    }
  });

  it("enforces MAX_CONTINUATION_FRAGMENTS on zero-byte continuation frames", () => {
    const sock = new PassThrough();
    let closedCode = 0;
    let closedReason = "";
    const conn = acceptWebSocket(
      {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          "sec-websocket-version": "13",
        },
      } as unknown as http.IncomingMessage,
      sock,
      Buffer.alloc(0),
      {
        onClose: (code, reason) => {
          closedCode = code;
          closedReason = reason;
        },
      },
    );
    expect(conn).not.toBeNull();

    // Start fragmented TEXT message with fin=0, opcode=1, 0-byte masked payload.
    const startFrame = Buffer.from([0x01, 0x80, 0x01, 0x02, 0x03, 0x04]);
    // Zero-byte masked continuation frame (fin=0, opcode=0, len=0).
    const emptyContinuation = Buffer.from([0x00, 0x80, 0x05, 0x06, 0x07, 0x08]);

    // 1 initial frame + 4095 zero-byte continuations = 4096 (at limit, still open).
    sock.emit(
      "data",
      Buffer.concat([startFrame, ...Array(4095).fill(emptyContinuation)]),
    );
    expect(conn?.closed).toBe(false);

    // 4096th zero-byte continuation (4097th fragment) MUST trip 1009 close.
    sock.emit("data", emptyContinuation);
    expect(conn?.closed).toBe(true);
    expect(closedCode).toBe(1009);
    expect(closedReason).toContain("Too many continuation fragments");
  });

  it("handles synchronous encodeFrame and writable.write errors in HerdrCoreFramedSession.sendFrame without uncaught throw", async () => {
    // 1. Synchronous writable.write throw fails pending RPCs, triggers onClose, and closes transport.
    let closedTransport = false;
    let onCloseError: Error | undefined;
    const writeErr = new Error("EPIPE synchronous write failure");
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    let throwOnWrite = false;
    const originalWrite = clientToServer.write.bind(clientToServer);
    clientToServer.write = ((
      chunk: unknown,
      encodingOrCb?:
        | BufferEncoding
        | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void,
    ): boolean => {
      if (throwOnWrite) {
        throw writeErr;
      }
      if (typeof encodingOrCb === "function") {
        return originalWrite(chunk, encodingOrCb);
      }
      if (encodingOrCb !== undefined) {
        return originalWrite(chunk, encodingOrCb, cb);
      }
      return originalWrite(chunk);
    }) as typeof clientToServer.write;

    clientToServer.once("data", (chunk: Buffer) => {
      const req = JSON.parse(chunk.toString("utf8").trim()) as {
        readonly id: number;
      };
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { generation: 1, framed: true, version: "0.1.21" },
        })}\n`,
      );
    });

    const { session } = await HerdrCoreFramedSession.connect(
      {
        connectTransport: async () => ({
          readable: serverToClient,
          writable: clientToServer,
          close: () => {
            closedTransport = true;
            clientToServer.end();
            serverToClient.end();
          },
        }),
      },
      {
        onClose: (err) => {
          onCloseError = err;
        },
      },
    );

    const pendingRpc = session.call("server.status", {}, 5_000);
    throwOnWrite = true;
    expect(() =>
      session.sendData(1, Buffer.from("hello", "utf8")),
    ).not.toThrow();
    await expect(pendingRpc).rejects.toThrow("EPIPE synchronous write failure");
    expect(onCloseError?.message).toBe("EPIPE synchronous write failure");
    expect(closedTransport).toBe(true);

    // 2. Oversized payload triggering encodeFrame throw also closes cleanly without escaping.
    let oversizeClosedTransport = false;
    let oversizeOnCloseError: Error | undefined;
    const serverToClient2 = new PassThrough();
    const clientToServer2 = new PassThrough();
    clientToServer2.once("data", (chunk: Buffer) => {
      const req = JSON.parse(chunk.toString("utf8").trim()) as {
        readonly id: number;
      };
      serverToClient2.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { generation: 1, framed: true, version: "0.1.21" },
        })}\n`,
      );
    });
    const { session: session2 } = await HerdrCoreFramedSession.connect(
      {
        connectTransport: async () => ({
          readable: serverToClient2,
          writable: clientToServer2,
          close: () => {
            oversizeClosedTransport = true;
            clientToServer2.end();
            serverToClient2.end();
          },
        }),
      },
      {
        onClose: (err) => {
          oversizeOnCloseError = err;
        },
      },
    );
    const oversizedPayload = new Uint8Array(32 * 1024 * 1024 + 1);
    expect(() => session2.sendData(1, oversizedPayload)).not.toThrow();
    expect(oversizeOnCloseError?.message).toContain("exceeds limit");
    expect(oversizeClosedTransport).toBe(true);
  });

  it("enforces loopback Host DNS rebinding defense, strict Origin/CORS policy, and HTTP bearer-only auth", async () => {
    // Unit checks on loopback Host validation helper.
    expect(isLoopbackHostHeader("127.0.0.1:49123", 49123)).toBe(true);
    expect(isLoopbackHostHeader("localhost:49123", 49123)).toBe(true);
    expect(isLoopbackHostHeader("LOCALHOST:49123", 49123)).toBe(true);
    expect(isLoopbackHostHeader("[::1]:49123", 49123)).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1", 49123)).toBe(true);
    expect(isLoopbackHostHeader("localhost", 49123)).toBe(true);
    expect(isLoopbackHostHeader("[::1]", 49123)).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:9999", 49123)).toBe(false);
    expect(isLoopbackHostHeader("rebind.evil.example:49123", 49123)).toBe(
      false,
    );
    expect(isLoopbackHostHeader("127.0.0.1.evil.example:49123", 49123)).toBe(
      false,
    );
    expect(isLoopbackHostHeader("sub.localhost:49123", 49123)).toBe(false);
    expect(isLoopbackHostHeader("0.0.0.0:49123", 49123)).toBe(false);
    expect(isLoopbackHostHeader(undefined, 49123)).toBe(false);
    expect(isLoopbackHostHeader("", 49123)).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.1:0", 49123)).toBe(false);
    expect(isLoopbackHostHeader("[::1]:49123/extra", 49123)).toBe(false);

    const mock = createInMemoryHerdrCore({
      onRpc: (method) => {
        if (method === "server.status") {
          return { version: "0.1.21", core: { id: "c1", name: "local" } };
        }
        if (method === "terminal.list") {
          return { terminals: [], machines: [] };
        }
        if (method === "terminal.attach") {
          return {
            channel: 1,
            terminal: { address: "t1", cols: 80, rows: 24, state: "live" },
          };
        }
        return { ok: true };
      },
    });

    let allowedOrigin: string | undefined = "http://127.0.0.1:3000";
    const bridge = new HerdrCoreLocalBridge({
      getAllowedOrigin: () => allowedOrigin,
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const token = bridge.token();

    const sendRawHttp = async (rawRequest: string): Promise<string> =>
      await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port });
        let data = "";
        sock.once("connect", () => sock.write(rawRequest));
        sock.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        sock.once("end", () => resolve(data));
        sock.once("error", reject);
      });

    // 1. DNS rebinding Host header rejected on HTTP (403 INVALID_HOST) and WS upgrade (403).
    const rebindHttp = await sendRawHttp(
      [
        "GET /herdr-core/status HTTP/1.1",
        `Host: attacker.example:${port}`,
        `Authorization: Bearer ${token}`,
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(rebindHttp).toContain("403 Forbidden");
    expect(rebindHttp).toContain("INVALID_HOST");

    const rebindWs = await sendRawHttp(
      [
        `GET /herdr-core/attach?address=t1&token=${encodeURIComponent(token)} HTTP/1.1`,
        `Host: attacker.example:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );
    expect(rebindWs).toContain("403 Forbidden");

    // 2. Ordinary HTTP endpoints MUST reject ?token= query auth (401) and require Bearer header.
    const queryTokenHttp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status?token=${encodeURIComponent(token)}`,
    );
    expect(queryTokenHttp.status).toBe(401);
    expect(queryTokenHttp.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );
    expect(queryTokenHttp.headers.get("referrer-policy")).toBe("no-referrer");

    // 3. Empty Origin, opaque `null` Origin, non-canonical Origin (path/userinfo),
    //    and missing Origin with Sec-Fetch-Site: cross-site or foreign Referer MUST fail closed (403).
    const emptyOriginHttp = await sendRawHttp(
      [
        "GET /herdr-core/status HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${token}`,
        "Origin: ",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(emptyOriginHttp).toContain("403 Forbidden");
    expect(emptyOriginHttp).toContain("FORBIDDEN_ORIGIN");

    for (const badOrigin of [
      "null",
      "http://127.0.0.1:3000/extra-path",
      "http://user:pass@127.0.0.1:3000",
      "https://evil.example",
    ]) {
      const resp = await fetch(`http://127.0.0.1:${port}/herdr-core/status`, {
        headers: {
          authorization: `Bearer ${token}`,
          origin: badOrigin,
        },
      });
      expect(resp.status).toBe(403);
    }

    const crossSiteNoOrigin = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          "sec-fetch-site": "cross-site",
        },
      },
    );
    expect(crossSiteNoOrigin.status).toBe(403);

    const foreignReferer = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          referer: "https://evil.example/attack",
        },
      },
    );
    expect(foreignReferer.status).toBe(403);

    // 4. OPTIONS preflight without Origin fails closed (403); with allowed Origin returns 204.
    const optionsNoOrigin = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      { method: "OPTIONS" },
    );
    expect(optionsNoOrigin.status).toBe(403);

    const optionsAllowed = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        method: "OPTIONS",
        headers: { origin: "http://127.0.0.1:3000" },
      },
    );
    expect(optionsAllowed.status).toBe(204);
    expect(optionsAllowed.headers.get("access-control-allow-origin")).toBe(
      "http://127.0.0.1:3000",
    );

    // 5. When getAllowedOrigin returns undefined, any Origin fails closed on both HTTP and WS.
    allowedOrigin = undefined;
    const unsetOriginHttp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          origin: "http://127.0.0.1:3000",
        },
      },
    );
    expect(unsetOriginHttp.status).toBe(403);

    const unsetOriginWs = await sendRawHttp(
      [
        `GET /herdr-core/attach?address=t1&token=${encodeURIComponent(token)} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Origin: http://127.0.0.1:3000",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );
    expect(unsetOriginWs).toContain("403 Forbidden");

    // 6. Protocol-relative URL, invalid doc names, non-string argv, and oversized Content-Length rejected.
    const protoRelHttp = await sendRawHttp(
      [
        "GET //evil.example/herdr-core/status HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${token}`,
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(protoRelHttp).toContain("400 Bad Request");

    for (const badDoc of ["..%20", ".%20", "foo%5Cbar", "bad%00doc", "a%2Fb"]) {
      const docRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/docs/${badDoc}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(docRes.status).toBe(400);
    }

    const badArgv = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminals`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ argv: ["sh", 123] }),
      },
    );
    expect(badArgv.status).toBe(400);

    const hugeContentLen = await sendRawHttp(
      [
        "POST /herdr-core/terminal/send HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${token}`,
        "Content-Type: application/json",
        "Content-Length: 999999999",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(hugeContentLen).toContain("413 Payload Too Large");

    // 7. Malformed base64 padding/length rejected.
    const badB64 = decodeAndValidatePutBase64("A", 64);
    expect(badB64.ok).toBe(false);

    // 8. Chunked oversized HTTP body (without Content-Length) returns 413 and closes cleanly.
    const chunkedOversize = await sendRawHttp(
      [
        "POST /herdr-core/terminal/send HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${token}`,
        "Content-Type: application/json",
        "Transfer-Encoding: chunked",
        "Connection: close",
        "",
        `${(2 * 1024 * 1024 + 64).toString(16)}`,
        "a".repeat(2 * 1024 * 1024 + 64),
        "0",
        "",
        "",
      ].join("\r\n"),
    );
    expect(chunkedOversize).toContain("413 Payload Too Large");

    // 9. Concurrent WS put operations beyond limit return TOO_MANY_REQUESTS without OOM.
    const holdPutResolvers: (() => void)[] = [];
    const slowPutConnect = async (): Promise<HerdrCoreTransport> => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      let framed = false;
      let lineBuf = "";
      const decoder = new FrameDecoder();
      clientToServer.on("data", (chunk: Buffer) => {
        if (!framed) {
          lineBuf += chunk.toString("utf8");
          const nl = lineBuf.indexOf("\n");
          if (nl === -1) return;
          const req = JSON.parse(lineBuf.slice(0, nl)) as { id: number };
          lineBuf = "";
          serverToClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { generation: 1, framed: true, version: "0.1.21" },
            })}\n`,
          );
          framed = true;
          return;
        }
        for (const frame of decoder.push(chunk)) {
          if (frame.channel !== RPC_CHANNEL || frame.kind !== FrameKind.DATA) {
            continue;
          }
          const req = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
          };
          if (req.method === "terminal.attach") {
            serverToClient.write(
              encodeFrame(
                RPC_CHANNEL,
                FrameKind.DATA,
                Buffer.from(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: {
                      channel: 1,
                      terminal: {
                        address: "t1",
                        cols: 80,
                        rows: 24,
                        state: "live",
                      },
                    },
                  }),
                  "utf8",
                ),
              ),
            );
          } else if (req.method === "terminal.put") {
            holdPutResolvers.push(() => {
              serverToClient.write(
                encodeFrame(
                  RPC_CHANNEL,
                  FrameKind.DATA,
                  Buffer.from(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: req.id,
                      result: { path: "/tmp/ok.txt" },
                    }),
                    "utf8",
                  ),
                ),
              );
            });
          }
        }
      });
      return {
        readable: serverToClient,
        writable: clientToServer,
        close: () => {
          clientToServer.end();
          serverToClient.end();
        },
      };
    };
    const putBridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: slowPutConnect }),
      log: silentLog,
    });
    const putPort = await putBridge.start();
    cleanups.push(() => putBridge.stop());
    const putWs = await openRawWsClient({
      port: putPort,
      path: `/herdr-core/attach?address=t1&observe=false&token=${encodeURIComponent(putBridge.token())}`,
    });
    cleanups.push(async () => putWs.close());
    await putWs.waitForMessage(
      (m) =>
        m.kind === "text" && m.data.toString("utf8").includes('"attached"'),
    );
    const tinyB64 = Buffer.from("x").toString("base64");
    for (let i = 0; i < 5; i += 1) {
      putWs.sendText(
        JSON.stringify({
          type: "put",
          name: `f${i}.txt`,
          data_base64: tinyB64,
        }),
      );
    }
    const tooManyPuts = await putWs.waitForMessage(
      (m) =>
        m.kind === "text" &&
        m.data.toString("utf8").includes("TOO_MANY_REQUESTS"),
    );
    expect(JSON.parse(tooManyPuts.data.toString("utf8"))).toMatchObject({
      type: "error",
      code: "TOO_MANY_REQUESTS",
    });
    for (const release of holdPutResolvers.splice(0)) release();
  });

  it("enforces RFC 6455 masking, control/close/UTF-8 compliance, O(N) chunked reassembly, and backpressure in ws-server", () => {
    expect(isValidWireCloseCode(1000)).toBe(true);
    expect(isValidWireCloseCode(1001)).toBe(true);
    expect(isValidWireCloseCode(4000)).toBe(true);
    expect(isValidWireCloseCode(1004)).toBe(false);
    expect(isValidWireCloseCode(1005)).toBe(false);
    expect(isValidWireCloseCode(1006)).toBe(false);
    expect(isValidWireCloseCode(1015)).toBe(false);
    expect(isValidWireCloseCode(999)).toBe(false);
    expect(isValidWireCloseCode(2999)).toBe(false);
    expect(isValidWireCloseCode(5000)).toBe(false);

    const makeReq = (overrides: Record<string, string | undefined> = {}) =>
      ({
        method: "GET",
        headers: {
          upgrade: "websocket",
          connection: "keep-alive, Upgrade",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          "sec-websocket-version": "13",
          ...overrides,
        },
      }) as unknown as http.IncomingMessage;

    const maskPayload = (
      firstByte: number,
      payload: Buffer,
      options: { masked?: boolean; extendedLen?: Buffer } = {},
    ): Buffer => {
      const masked = options.masked ?? true;
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const maskBit = masked ? 0x80 : 0x00;
      let header: Buffer;
      if (options.extendedLen) {
        header = Buffer.concat([Buffer.from([firstByte]), options.extendedLen]);
      } else if (payload.length < 126) {
        header = Buffer.from([firstByte, maskBit | payload.length]);
      } else {
        header = Buffer.alloc(4);
        header[0] = firstByte;
        header[1] = maskBit | 126;
        header.writeUInt16BE(payload.length, 2);
      }
      if (!masked) {
        return Buffer.concat([header, payload]);
      }
      const maskedData = Buffer.allocUnsafe(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        maskedData[i] = payload[i]! ^ mask[i & 3]!;
      }
      return Buffer.concat([header, mask, maskedData]);
    };

    // 1. Handshake rejects missing Connection: Upgrade, non-GET method, and non-16-byte key.
    expect(
      acceptWebSocket(
        makeReq({ connection: "keep-alive" }),
        new PassThrough(),
        Buffer.alloc(0),
        {},
      ),
    ).toBeNull();
    expect(
      acceptWebSocket(
        {
          ...makeReq(),
          method: "POST",
        } as unknown as http.IncomingMessage,
        new PassThrough(),
        Buffer.alloc(0),
        {},
      ),
    ).toBeNull();
    expect(
      acceptWebSocket(
        makeReq({
          "sec-websocket-key": Buffer.from("short").toString("base64"),
        }),
        new PassThrough(),
        Buffer.alloc(0),
        {},
      ),
    ).toBeNull();

    // 2. Unmasked client frame MUST close with 1002.
    {
      const sock = new PassThrough();
      let code = 0;
      const conn = acceptWebSocket(makeReq(), sock, Buffer.alloc(0), {
        onClose: (c) => {
          code = c;
        },
      });
      expect(conn).not.toBeNull();
      sock.emit(
        "data",
        maskPayload(0x81, Buffer.from("hi"), { masked: false }),
      );
      expect(code).toBe(1002);
      expect(conn?.closed).toBe(true);
    }

    // 3. Fragmented control frame, oversized control frame (fail-fast on 2-byte header),
    //    reserved control opcode 0xB, unexpected continuation, interleaved data, and 64-bit MSB=1 -> 1002.
    const protocolViolations: readonly Buffer[] = [
      // Fragmented PING (fin=0, opcode=0x9)
      Buffer.from([0x09, 0x80, 1, 2, 3, 4]),
      // Oversized PING header (fin=1, opcode=0x9, len=126 — fails immediately without payload!)
      Buffer.from([0x89, 0x80 | 126, 0x00, 0x7e]),
      // Reserved control opcode 0xB
      Buffer.from([0x8b, 0x80, 1, 2, 3, 4]),
      // Unexpected continuation when no fragmented message started
      Buffer.from([0x80, 0x80, 1, 2, 3, 4]),
      // 64-bit length with MSB=1
      Buffer.from([0x82, 0x80 | 127, 0x80, 0, 0, 0, 0, 0, 0, 1]),
    ];
    for (const badFrame of protocolViolations) {
      const sock = new PassThrough();
      let code = 0;
      const conn = acceptWebSocket(makeReq(), sock, Buffer.alloc(0), {
        onClose: (c) => {
          code = c;
        },
      });
      expect(conn).not.toBeNull();
      sock.emit("data", badFrame);
      expect(code).toBe(1002);
      expect(conn?.closed).toBe(true);
    }

    // 4. Interleaved TEXT frame inside an open fragmented TEXT sequence -> 1002 immediately.
    {
      const sock = new PassThrough();
      let code = 0;
      const conn = acceptWebSocket(makeReq(), sock, Buffer.alloc(0), {
        onClose: (c) => {
          code = c;
        },
      });
      sock.emit("data", maskPayload(0x01, Buffer.from("part1")));
      expect(conn?.closed).toBe(false);
      sock.emit("data", Buffer.from([0x81, 0x81])); // 2-byte header alone trips 1002
      expect(code).toBe(1002);
      expect(conn?.closed).toBe(true);
    }

    // 5. Continuation frame exceeding maxMessageBytes fails fast with 1009 on header before payload arrives.
    {
      const sock = new PassThrough();
      let code = 0;
      const conn = acceptWebSocket(
        makeReq(),
        sock,
        Buffer.alloc(0),
        {
          onClose: (c) => {
            code = c;
          },
        },
        { maxMessageBytes: 10 },
      );
      sock.emit("data", maskPayload(0x01, Buffer.from("123456"))); // 6 bytes
      expect(conn?.closed).toBe(false);
      // Header alone declares 5 more bytes (6 + 5 > 10) — rejects immediately without payload!
      sock.emit("data", Buffer.from([0x80, 0x80 | 5]));
      expect(code).toBe(1009);
      expect(conn?.closed).toBe(true);
    }

    // 6. Close frame with 1-byte payload -> 1002; Close frame with illegal code 1006 -> 1002;
    //    Invalid UTF-8 in TEXT frame or Close reason -> 1007.
    for (const [frame, expectedCode] of [
      [maskPayload(0x88, Buffer.from([0x03])), 1002],
      [maskPayload(0x88, Buffer.from([0x03, 0xee])), 1002], // 1006
      [maskPayload(0x81, Buffer.from([0xff, 0xfe])), 1007], // invalid UTF-8 text
      [maskPayload(0x88, Buffer.from([0x03, 0xe8, 0xff, 0xfe])), 1007], // invalid UTF-8 close reason
    ] as const) {
      const sock = new PassThrough();
      let code = 0;
      const conn = acceptWebSocket(makeReq(), sock, Buffer.alloc(0), {
        onClose: (c) => {
          code = c;
        },
      });
      sock.emit("data", frame);
      expect(code).toBe(expectedCode);
      expect(conn?.closed).toBe(true);
    }

    // 7. Split multi-byte UTF-8 across continuation fragments streamed 1 byte at a time reassembles cleanly.
    {
      const sock = new PassThrough();
      const texts: string[] = [];
      const conn = acceptWebSocket(makeReq(), sock, Buffer.alloc(0), {
        onText: (t) => texts.push(t),
      });
      const utf8Bytes = Buffer.from("hello \u2603 world", "utf8");
      // Split right in the middle of the 3-byte snowman character.
      const f1 = maskPayload(0x01, utf8Bytes.subarray(0, 7));
      const f2 = maskPayload(0x80, utf8Bytes.subarray(7));
      const combined = Buffer.concat([f1, f2]);
      for (let i = 0; i < combined.length; i += 1) {
        sock.emit("data", combined.subarray(i, i + 1));
      }
      expect(conn?.closed).toBe(false);
      expect(texts).toEqual(["hello \u2603 world"]);
      conn?.close(1000, "done");
    }

    // 8. Slow-consumer backpressure cap terminates connection when outbound buffer exceeds maxBufferedBytes.
    {
      const sock = new PassThrough({ highWaterMark: 16 });
      let closedCode = 0;
      const conn = acceptWebSocket(
        makeReq(),
        sock,
        Buffer.alloc(0),
        {
          onClose: (c) => {
            closedCode = c;
          },
        },
        { maxBufferedBytes: 1024 },
      );
      expect(conn).not.toBeNull();
      // Do not consume from `sock` readable side so writableLength builds up.
      const ping120 = maskPayload(0x89, Buffer.alloc(120, 0x61));
      for (let i = 0; i < 20 && !conn?.closed; i += 1) {
        sock.emit("data", ping120);
      }
      expect(conn?.closed).toBe(true);
      expect(closedCode).toBe(1008);
      expect(sock.destroyed).toBe(true);
    }
  });

  it("rejects relative/UNC PATH & HC_SOCKET in detector and cleans up synchronous RPC write errors", async () => {
    // Relative PATH / HC_INSTALL_DIR and Windows UNC paths MUST be ignored.
    const foundPosix = locateHerdrCoreBinary({
      platform: "darwin",
      env: {
        HC_INSTALL_DIR: "./relative",
        PATH: ".:relative/bin://network/bin",
      },
      homeDir: "/Users/alice",
      isExecutable: (p) =>
        p === "relative/hc" || p === "hc" || p === "//network/bin/hc",
    });
    expect(foundPosix).toBeNull();

    const foundWinUnc = locateHerdrCoreBinary({
      platform: "win32",
      env: {
        HC_INSTALL_DIR: "\\\\evil.example\\share",
        PATH: "\\\\evil.example\\bin;relative\\bin",
      },
      homeDir: "C:\\Users\\Alice",
      isExecutable: (p) => p.includes("evil.example") || !p.startsWith("C:"),
    });
    expect(foundWinUnc).toBeNull();

    // Windows UNC HC_SOCKET falls back to local default socket path.
    expect(
      resolveHerdrCoreSocketPath({
        platform: "win32",
        env: {
          HC_SOCKET: "\\\\evil.example\\share\\core.sock",
          LOCALAPPDATA: "\\\\evil.example\\appdata",
        },
        homeDir: "C:\\Users\\Alice",
      }),
    ).toBe(
      "C:\\Users\\Alice\\AppData\\Local\\herdr-core\\default\\default.sock",
    );

    // World-writable binary on POSIX is rejected by defaultIsExecutable.
    if (process.platform !== "win32") {
      const dir = tempDirectory();
      const worldWritableBin = path.join(dir, "hc");
      writeFileSync(worldWritableBin, "#!/bin/sh\necho hc 0.1.21\n", "utf8");
      chmodSync(worldWritableBin, 0o777);
      const found = locateHerdrCoreBinary({
        platform: process.platform,
        env: { HC_INSTALL_DIR: dir, PATH: "" },
        homeDir: dir,
      });
      expect(found).not.toBe(worldWritableBin);
    }

    // callHerdrCoreRpc synchronous writable.write throw closes transport and rejects cleanly.
    let closedTransport = false;
    await expect(
      callHerdrCoreRpc(
        {
          connectTransport: async () => {
            const readable = new PassThrough();
            const writable = new PassThrough();
            writable.write = (() => {
              throw new Error("EPIPE sync write");
            }) as typeof writable.write;
            return {
              readable,
              writable,
              close: () => {
                closedTransport = true;
                readable.end();
                writable.end();
              },
            };
          },
        },
        "server.status",
        {},
      ),
    ).rejects.toThrow("EPIPE sync write");
    expect(closedTransport).toBe(true);

    // FrameDecoder rejects oversized payload length and clears buffer state.
    const decoder = new FrameDecoder(16);
    const oversizedHeader = Buffer.alloc(9);
    oversizedHeader.writeUInt32LE(1, 0);
    oversizedHeader.writeUInt8(FrameKind.DATA, 4);
    oversizedHeader.writeUInt32LE(32, 5);
    expect(() => decoder.push(oversizedHeader)).toThrow("exceeds limit");
    // After clearing on error, decoder can cleanly parse a fresh valid frame.
    const validFrame = encodeFrame(1, FrameKind.DATA, Buffer.from("ok"));
    expect(decoder.push(validFrame)).toHaveLength(1);
  });

  it("probeHerdrCoreFast and getActivitySummary never spawn hc --version subprocesses", async () => {
    const runCommand = vi.fn(async () => ({
      stdout: "hc 0.1.21\n",
      stderr: "",
    }));
    const fast = probeHerdrCoreFast({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
      isSocket: () => false,
      runCommand,
    });
    expect(fast.running).toBe(false);
    expect(runCommand).not.toHaveBeenCalled();

    const bridge = new HerdrCoreLocalBridge({
      detectorDeps: {
        platform: "darwin",
        homeDir: "/Users/alice",
        env: {},
        isSocket: () => false,
        runCommand,
      },
      log: silentLog,
    });
    const summary = await bridge.getActivitySummary();
    expect(summary).toEqual({
      available: false,
      workingCount: 0,
      blockedCount: 0,
    });
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("streams ordered SSE snapshots and multi-line incremental events from GET /herdr-core/events with credit flow control", async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const receivedCredits: number[] = [];
    let closedByClient = false;

    const decoder = new FrameDecoder();
    let framed = false;
    let handshakeBuf = Buffer.alloc(0);

    clientToServer.on("data", (chunk: Buffer) => {
      if (!framed) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const nl = handshakeBuf.indexOf(0x0a);
        if (nl === -1) return;
        const line = handshakeBuf.subarray(0, nl).toString("utf8");
        const rest = handshakeBuf.subarray(nl + 1);
        const req = JSON.parse(line) as { id: number; method: string };
        expect(req.method).toBe("hello");
        framed = true;
        serverToClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { framed: true, generation: 1 },
          })}\n`,
        );
        if (rest.length > 0) {
          for (const frame of decoder.push(rest)) {
            handleServerFrame(frame);
          }
        }
        return;
      }
      for (const frame of decoder.push(chunk)) {
        handleServerFrame(frame);
      }
    });

    function handleServerFrame(frame: {
      channel: number;
      kind: number;
      payload: Buffer;
    }) {
      if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
        const req = JSON.parse(frame.payload.toString("utf8")) as {
          id: number;
          method: string;
        };
        if (req.method === "events.subscribe") {
          const reply = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                channel: 7,
                seq: 1,
                terminals: [
                  {
                    address: "t1",
                    state: "live",
                    cwd: "/tmp/demo",
                    argv: ["zsh"],
                    labels: {},
                    cols: 100,
                    rows: 30,
                    created_ms: 1000,
                  },
                ],
              },
            }),
            "utf8",
          );
          serverToClient.write(encodeFrame(0, FrameKind.DATA, reply));

          // Emit two JSON-RPC notifications packed into one DATA frame (matching real hc 0.1.21).
          const packed = Buffer.from(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "event",
              params: {
                seq: 2,
                terminal: "t1",
                type: "status",
                data: {
                  reported: true,
                  status: { state: "working", app: "codex" },
                },
              },
            })}\n${JSON.stringify({
              jsonrpc: "2.0",
              method: "event",
              params: {
                seq: 3,
                terminal: "t1",
                type: "status",
                data: {
                  reported: true,
                  status: {
                    state: "blocked",
                    kind: "permission",
                    app: "codex",
                  },
                },
              },
            })}\n`,
            "utf8",
          );
          setTimeout(() => {
            serverToClient.write(encodeFrame(7, FrameKind.DATA, packed));
          }, 15);
        }
      } else if (frame.channel === 7 && frame.kind === FrameKind.CREDIT) {
        receivedCredits.push(frame.payload.readUInt32LE(0));
      } else if (frame.channel === 7 && frame.kind === FrameKind.CLOSE) {
        closedByClient = true;
      }
    }

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({
        connectTransport: async () => ({
          readable: serverToClient,
          writable: clientToServer,
          close: () => {
            clientToServer.end();
            serverToClient.end();
          },
        }),
      }),
      log: silentLog,
    });
    const port = await bridge.start();

    try {
      // Unauthenticated request is rejected with 401.
      const unauthRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/events`,
      );
      expect(unauthRes.status).toBe(401);

      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/herdr-core/events`, {
        headers: { authorization: `Bearer ${bridge.token()}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");

      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = "";
      while (!text.includes('"state":"blocked"')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += dec.decode(chunk.value, { stream: true });
      }
      controller.abort();
      reader.releaseLock();

      expect(text).toContain("event: snapshot");
      expect(text).toContain('"address":"t1"');
      expect(text).toContain("event: event");
      expect(text).toContain('"state":"working"');
      expect(text).toContain('"state":"blocked"');
      expect(receivedCredits.length).toBeGreaterThan(0);

      await new Promise((r) => setTimeout(r, 30));
      expect(closedByClient).toBe(true);
    } finally {
      await bridge.stop();
    }
  });
});
