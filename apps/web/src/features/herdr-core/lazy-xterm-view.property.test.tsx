import { act, cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HerdrCoreClient } from "./api";
import { LazyXtermView } from "./lazy-xterm-view";

// Covers commit fd65469fe (xterm-attach-session-reconnect-termination).

const MAX_RECONNECT_ATTEMPTS = 5;

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const proposeDimensions =
  vi.fn<() => { cols: number; rows: number } | undefined>();
const resize = vi.fn();

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 100;
    rows = 30;
    options: { theme?: unknown } = {};
    textarea: HTMLTextAreaElement | undefined = undefined;
    open(container: HTMLElement) {
      Object.defineProperties(container, {
        clientWidth: { value: 800 },
        clientHeight: { value: 450 },
      });
    }
    write() {}
    resize(cols: number, rows: number) {
      resize(cols, rows);
      this.cols = cols;
      this.rows = rows;
    }
    focus() {}
    loadAddon() {}
    onData() {
      return { dispose: () => {} };
    }
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit() {}
    proposeDimensions = proposeDimensions;
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  url: string;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  send = vi.fn<(data: string) => void>();

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    for (const listener of this.listeners.get("open") ?? []) {
      listener(new Event("open"));
    }
  }

  emitMessage(data: unknown) {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }

  emitError() {
    for (const listener of this.listeners.get("error") ?? []) {
      listener(new Event("error"));
    }
  }

  emitClose() {
    this.readyState = FakeWebSocket.CLOSED;
    for (const listener of this.listeners.get("close") ?? []) {
      listener(new Event("close"));
    }
  }
}

function makeStubClient(): HerdrCoreClient {
  return {
    buildAttachWsUrl: ({
      address,
      resumed,
    }: {
      address: string;
      resumed?: boolean;
    }) =>
      `ws://127.0.0.1:9999/attach/${encodeURIComponent(address)}?resumed=${String(resumed)}`,
    putFile: vi.fn(async () => ({ path: "/tmp/file" })),
    sendPrompt: vi.fn(async () => undefined),
  } as unknown as HerdrCoreClient;
}

async function flushDynamicImports() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

type WsEventOp =
  | "open"
  | "attached"
  | "output"
  | "error"
  | "closed_msg"
  | "close"
  | "tick";

describe("LazyXtermView attach session", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    proposeDimensions.mockReset();
    resize.mockClear();
    FakeWebSocket.instances = [];
  });

  it.each([false, true])(
    "keeps observed output within the viewport on attach, remount and layout changes (size control %s)",
    async (sizeControl) => {
      vi.useFakeTimers();
      vi.stubGlobal("WebSocket", FakeWebSocket);
      let onResize: () => void;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            onResize = callback;
          }
          observe() {}
          disconnect() {}
        },
      );
      const client = makeStubClient();
      for (const mount of [0, 1]) {
        proposeDimensions.mockReturnValue({ cols: 90, rows: 22 });
        const view = render(<LazyXtermView address="t1" client={client} />);
        await act(async () => {
          await vi.waitFor(() =>
            expect(FakeWebSocket.instances).toHaveLength(mount + 1),
          );
        });
        const ws = FakeWebSocket.instances[mount]!;
        act(() => {
          ws.emitOpen();
          ws.emitMessage(
            JSON.stringify({
              type: "attached",
              observe: true,
              size_control: sizeControl,
              cols: 100,
              rows: 24,
            }),
          );
        });
        if (!sizeControl) expect(resize).toHaveBeenLastCalledWith(90, 22);
        act(() => {
          ws.emitMessage(
            JSON.stringify({
              type: sizeControl ? "size_control" : "resize",
              leads: false,
              cols: 80,
              rows: 26,
            }),
          );
        });
        expect(resize).toHaveBeenLastCalledWith(80, 22);

        for (const rows of [20, 30]) {
          proposeDimensions.mockReturnValue({ cols: 90, rows });
          act(() => {
            onResize();
            vi.advanceTimersByTime(100);
          });
          expect(resize).toHaveBeenLastCalledWith(80, Math.min(rows, 26));
        }

        const sent = ws.send.mock.calls.map(([data]) => JSON.parse(data));
        expect(sent).not.toContainEqual(
          expect.objectContaining({ type: "resize" }),
        );
        if (sizeControl) {
          expect(sent).toContainEqual(
            expect.objectContaining({
              type: "facts",
              size: { cols: 90, rows: 30 },
            }),
          );
        }
        expect(FakeWebSocket.instances).toHaveLength(mount + 1);
        view.unmount();
        resize.mockClear();
      }
    },
  );

  it("stops reconnecting after MAX_RECONNECT_ATTEMPTS without attached, resets only on attached, terminates on closed message, and cleans up on unmount", async () => {
    const opArb: fc.Arbitrary<WsEventOp> = fc.constantFrom(
      "open",
      "attached",
      "output",
      "error",
      "closed_msg",
      "close",
      "tick",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { maxLength: 30, minLength: 1 }),
        fc.boolean(),
        async (ops, unmountMidway) => {
          cleanup();
          FakeWebSocket.instances = [];
          vi.useFakeTimers();
          vi.stubGlobal("WebSocket", FakeWebSocket);

          try {
            const client = makeStubClient();
            const { container, unmount } = render(
              <LazyXtermView address="pane-1" client={client} />,
            );

            await act(async () => {
              await flushDynamicImports();
            });
            expect(FakeWebSocket.instances.length).toBe(1);

            // Reference model of reconnect state machine
            let activeWs: FakeWebSocket | null = FakeWebSocket.instances[0]!;
            let attempts = 0;
            let terminalClosed = false;
            let pendingReconnect = false;
            let disposed = false;

            const currentPhase = () =>
              container
                .querySelector("[data-pty-phase]")
                ?.getAttribute("data-pty-phase");

            for (let i = 0; i < ops.length; i += 1) {
              const op = ops[i]!;
              if (unmountMidway && i === Math.floor(ops.length / 2)) {
                unmount();
                disposed = true;
                activeWs = null;
                pendingReconnect = false;
              }

              const beforeCount = FakeWebSocket.instances.length;
              const target =
                activeWs ??
                FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;

              await act(async () => {
                switch (op) {
                  case "open":
                    target.emitOpen();
                    break;
                  case "attached":
                    if (terminalClosed) break;
                    target.emitMessage(
                      JSON.stringify({
                        cols: 100,
                        observe: true,
                        rows: 30,
                        type: "attached",
                      }),
                    );
                    if (!disposed && activeWs === target) {
                      attempts = 0;
                    }
                    break;
                  case "output":
                    target.emitMessage(new Uint8Array([65, 66]).buffer);
                    break;
                  case "error":
                    target.emitError();
                    break;
                  case "closed_msg":
                    target.emitMessage(JSON.stringify({ type: "closed" }));
                    if (!disposed && activeWs === target) {
                      terminalClosed = true;
                      pendingReconnect = false;
                    }
                    break;
                  case "close":
                    target.emitClose();
                    if (!disposed && activeWs === target) {
                      activeWs = null;
                      if (
                        !terminalClosed &&
                        attempts < MAX_RECONNECT_ATTEMPTS
                      ) {
                        attempts += 1;
                        pendingReconnect = true;
                      } else {
                        pendingReconnect = false;
                      }
                    }
                    break;
                  case "tick":
                    vi.advanceTimersByTime(15_000);
                    if (!disposed && !terminalClosed && pendingReconnect) {
                      pendingReconnect = false;
                      activeWs =
                        FakeWebSocket.instances[
                          FakeWebSocket.instances.length - 1
                        ]!;
                    }
                    break;
                }
              });

              if (disposed) {
                // Once disposed, zero new WebSockets may ever be opened
                expect(FakeWebSocket.instances.length).toBe(beforeCount);
              } else if (terminalClosed) {
                // Once terminal closed message arrives, zero new sockets ever open
                expect(FakeWebSocket.instances.length).toBe(beforeCount);
                expect(currentPhase()).toBe("closed");
              } else if (op === "tick" && !pendingReconnect && activeWs) {
                // Valid reconnect or already connected
                expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(
                  beforeCount,
                );
              }
            }

            if (!disposed) {
              // Now drive repeated open -> close cycles WITHOUT attached:
              // reconnects must strictly halt after remaining budget is exhausted!
              if (pendingReconnect && !terminalClosed) {
                await act(async () => {
                  vi.advanceTimersByTime(15_000);
                });
                activeWs =
                  FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
              }

              const startCount = FakeWebSocket.instances.length;
              const expectedRemainingOpens = terminalClosed
                ? 0
                : Math.max(0, MAX_RECONNECT_ATTEMPTS - attempts);

              for (
                let cycle = 0;
                cycle < MAX_RECONNECT_ATTEMPTS + 4;
                cycle += 1
              ) {
                const latest =
                  FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
                await act(async () => {
                  // Bare open without `{ type: "attached" }` MUST NOT reset attempts!
                  latest.emitOpen();
                  latest.emitClose();
                  vi.advanceTimersByTime(20_000);
                });
              }

              expect(FakeWebSocket.instances.length).toBe(
                startCount + expectedRemainingOpens,
              );
              expect(currentPhase()).toBe("closed");

              // Advancing time further spawns zero sockets
              const finalCount = FakeWebSocket.instances.length;
              await act(async () => {
                vi.advanceTimersByTime(120_000);
              });
              expect(FakeWebSocket.instances.length).toBe(finalCount);
            }
          } finally {
            cleanup();
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
