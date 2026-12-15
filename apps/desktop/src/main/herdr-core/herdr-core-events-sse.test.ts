import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { Logger } from "../log.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { handleHerdrCoreEventsSse } from "./events-sse.js";
import {
  encodeFrame,
  FrameDecoder,
  FrameKind,
  HerdrCoreFramedSession,
  type FramedSessionHandlers,
} from "./protocol.js";

const silentLog: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("HerdrCoreLocalBridge GET /herdr-core/events SSE", () => {
  it("streams ordered SSE snapshots and multi-line incremental events with credit flow control", async () => {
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
                  title: "\u7ec8\u7aef",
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
            const split = packed.indexOf(Buffer.from("\u7ec8")) + 1;
            serverToClient.write(
              encodeFrame(7, FrameKind.DATA, packed.subarray(0, split)),
            );
            serverToClient.write(
              encodeFrame(7, FrameKind.DATA, packed.subarray(split)),
            );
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

      expect(text).toContain("\u7ec8\u7aef");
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

describe("events.subscribe lifecycle", () => {
  it.each(["early close", "queue overflow", "slow reader"])(
    "releases the session on %s",
    async (mode) => {
      const activeSessions = new Set<{ close: () => void }>();
      const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
      const res = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        writeHead: vi.fn(),
        write: vi.fn(() => mode !== "slow reader"),
        end: vi.fn(),
        writableLength: 0,
      });
      const writeError = vi.fn();
      const sendCredit = vi.fn(),
        close = vi.fn();
      const payload = Buffer.from('{"method":"heartbeat"}\n');
      let handlers: FramedSessionHandlers = {};
      const connect = vi
        .spyOn(HerdrCoreFramedSession, "connect")
        .mockImplementation(async (_target, h = {}) => {
          handlers = h;
          const session = {
            close,
            sendCredit,
            sendCloseChannel: vi.fn(),
            call: async () => {
              if (mode === "early close")
                h.onFrame?.({
                  channel: 3,
                  kind: FrameKind.CLOSE,
                  payload: Buffer.alloc(0),
                });
              if (mode === "queue overflow")
                for (let i = 0; i < 513; i++)
                  h.onFrame?.({ channel: 3, kind: FrameKind.DATA, payload });
              return { channel: 3, seq: 1, terminals: [] };
            },
          };
          return {
            session: session as unknown as HerdrCoreFramedSession,
            hello: {},
          };
        });
      vi.useFakeTimers();
      try {
        await handleHerdrCoreEventsSse({
          req: req as unknown as IncomingMessage,
          res: res as unknown as ServerResponse,
          target: {},
          query: new URLSearchParams(),
          extraHeaders: {},
          activeSessions,
          writeError,
          validateIdentifier: () => null,
        });
        if (mode === "slow reader") {
          handlers.onFrame?.({ channel: 3, kind: FrameKind.DATA, payload });
          expect(sendCredit).not.toHaveBeenCalled();
          res.emit("drain");
          expect(sendCredit).toHaveBeenCalledWith(3, payload.length);
          res.emit("close");
        }
        if (mode === "queue overflow")
          expect(writeError).toHaveBeenCalledOnce();
        else expect(res.end).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(res.listenerCount("drain")).toBe(0);
        expect(activeSessions.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        connect.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});
