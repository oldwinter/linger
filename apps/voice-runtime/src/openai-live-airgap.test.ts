import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  enforceVoiceAirgapOnActiveSockets,
  setVoiceAirgapEnvOverrideForTest,
} from "./airgap.js";
import { LiveSessionError, type LiveSetup } from "./live-session.js";
import { OpenAILiveSession } from "./openai-live.js";
import { XaiLiveSession } from "./xai-live.js";

const { behavior, constructedSockets, MockCloudSocket } = await vi.hoisted(
  async () => {
    const { EventEmitter: EE } = await import("node:events");
    interface HoistedBehavior {
      autoOpen: boolean;
      autoStartOpenAI: boolean;
      autoUpdateXai: boolean;
    }
    const hoistedBehavior: HoistedBehavior = {
      autoOpen: true,
      autoStartOpenAI: true,
      autoUpdateXai: true,
    };
    const sockets: HoistedMockCloudSocket[] = [];

    class HoistedMockCloudSocket extends EE {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      readonly url: string;
      readonly options: unknown;
      readyState = HoistedMockCloudSocket.CONNECTING;
      bufferedAmount = 0;
      terminateCalls = 0;
      closeCalls = 0;
      sent: string[] = [];

      constructor(url: string | URL, options?: unknown) {
        super();
        this.url = String(url);
        this.options = options;
        sockets.push(this);
        if (hoistedBehavior.autoOpen) {
          queueMicrotask(() => {
            if (this.readyState !== HoistedMockCloudSocket.CONNECTING) return;
            this.readyState = HoistedMockCloudSocket.OPEN;
            this.emit("open");
          });
        }
      }

      send(data: string | Buffer): void {
        const text = typeof data === "string" ? data : data.toString("utf8");
        this.sent.push(text);
        let parsed: { type?: string } | undefined;
        try {
          parsed = JSON.parse(text) as { type?: string };
        } catch {
          return;
        }
        if (
          parsed.type === "session.start" &&
          hoistedBehavior.autoStartOpenAI
        ) {
          queueMicrotask(() => {
            if (this.readyState !== HoistedMockCloudSocket.OPEN) return;
            this.emit(
              "message",
              Buffer.from(
                JSON.stringify({
                  type: "session.started",
                  session: { model: "gpt-live-1.1" },
                }),
              ),
            );
          });
        } else if (
          parsed.type === "session.update" &&
          hoistedBehavior.autoUpdateXai
        ) {
          queueMicrotask(() => {
            if (this.readyState !== HoistedMockCloudSocket.OPEN) return;
            this.emit(
              "message",
              Buffer.from(JSON.stringify({ type: "session.updated" })),
              false,
            );
          });
        }
      }

      ping(): void {}

      close(): void {
        this.closeCalls += 1;
        if (this.readyState === HoistedMockCloudSocket.CLOSED) return;
        this.readyState = HoistedMockCloudSocket.CLOSED;
        this.emit("close", 1000, Buffer.alloc(0));
      }

      terminate(): void {
        this.terminateCalls += 1;
        if (this.readyState === HoistedMockCloudSocket.CLOSED) return;
        this.readyState = HoistedMockCloudSocket.CLOSED;
        this.emit("close", 1006, Buffer.alloc(0));
      }
    }

    return {
      behavior: hoistedBehavior,
      constructedSockets: sockets,
      MockCloudSocket: HoistedMockCloudSocket,
    };
  },
);

vi.mock("ws", () => ({
  default: MockCloudSocket,
  WebSocket: MockCloudSocket,
}));

const baseSetup: LiveSetup = {
  instructions: "Be brief.",
  tools: [],
  history: [],
};

function writeAirgapState(homeDir: string, enabled: boolean): void {
  fs.writeFileSync(
    path.join(homeDir, "airgap-state.json"),
    JSON.stringify({ version: 1, enabled, source: "test" }),
  );
}

function makeFakeWatcher(): {
  watcher: fs.FSWatcher;
  close: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn();
  const watcher = Object.assign(new EventEmitter(), {
    close,
    unref: vi.fn(),
  }) as unknown as fs.FSWatcher;
  return { watcher, close };
}

describe("OpenAILiveSession and XaiLiveSession Air-Gap enforcement and cleanup", () => {
  let tmpHome = "";
  let fakeWatcher: ReturnType<typeof makeFakeWatcher>;
  let watchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    constructedSockets.length = 0;
    behavior.autoOpen = true;
    behavior.autoStartOpenAI = true;
    behavior.autoUpdateXai = true;
    tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-openai-airgap-test-"),
    );
    writeAirgapState(tmpHome, false);
    setVoiceAirgapEnvOverrideForTest({ LINGER_HOME: tmpHome });
    fakeWatcher = makeFakeWatcher();
    watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher.watcher);
  });

  afterEach(() => {
    setVoiceAirgapEnvOverrideForTest(undefined);
    watchSpy.mockRestore();
    vi.useRealTimers();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("fails closed before WebSocket construction when Air-Gap is enabled via state file or env", async () => {
    writeAirgapState(tmpHome, true);
    const rejectedSetup = Promise.reject(new Error("setup should be ignored"));

    await expect(
      OpenAILiveSession.open({
        apiKey: "test-key",
        setup: rejectedSetup,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LiveSessionError &&
        err.code === "airgap_blocked" &&
        err.transient === false,
    );

    expect(constructedSockets).toHaveLength(0);
    expect(watchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Also enforce when LINGER_AIRGAP_MODE env var is enabled directly.
    writeAirgapState(tmpHome, false);
    setVoiceAirgapEnvOverrideForTest({
      LINGER_HOME: tmpHome,
      LINGER_AIRGAP_MODE: "1",
    });

    await expect(
      OpenAILiveSession.open({
        apiKey: "test-key",
        setup: Promise.resolve(baseSetup),
      }),
    ).rejects.toMatchObject({ code: "airgap_blocked", transient: false });

    expect(constructedSockets).toHaveLength(0);
    expect(watchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tears down an active OpenAILiveSession immediately when Air-Gap turns ON and leaks zero timers", async () => {
    const session = await OpenAILiveSession.open({
      apiKey: "test-key",
      setup: Promise.resolve(baseSetup),
    });
    expect(constructedSockets).toHaveLength(1);
    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    const socket = constructedSockets[0]!;
    const eventsOutcome = (async () => {
      for await (const _event of session.events()) {
        // Consume until session ends.
      }
      return undefined;
    })().catch((error: unknown) => error);

    writeAirgapState(tmpHome, true);
    await vi.advanceTimersByTimeAsync(1_000);

    const err = await eventsOutcome;
    expect(err).toBeInstanceOf(LiveSessionError);
    expect(err).toMatchObject({ code: "airgap_blocked", transient: false });
    expect(socket.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unsubscribes the Air-Gap watcher cleanly on normal OpenAILiveSession close", async () => {
    const session = await OpenAILiveSession.open({
      apiKey: "test-key",
      setup: Promise.resolve(baseSetup),
    });
    const socket = constructedSockets[0]!;
    expect(vi.getTimerCount()).toBe(1);

    const closing = session.close();
    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "session.closed" })),
    );
    await closing;

    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const terminateBeforeToggle = socket.terminateCalls;
    writeAirgapState(tmpHome, true);
    enforceVoiceAirgapOnActiveSockets();
    expect(socket.terminateCalls).toBe(terminateBeforeToggle);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up watcher and startup timer on OpenAILiveSession error and startup timeout", async () => {
    behavior.autoStartOpenAI = false;

    // Socket error before session.started.
    const openingErr = OpenAILiveSession.open({
      apiKey: "test-key",
      setup: Promise.resolve(baseSetup),
    });
    await Promise.resolve();
    const errSocket = constructedSockets[0]!;
    errSocket.emit("error", new Error("connection reset"));
    await expect(openingErr).rejects.toMatchObject({
      code: "live_socket_error",
      transient: true,
    });
    expect(errSocket.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Startup timeout after 15 s.
    fakeWatcher = makeFakeWatcher();
    watchSpy.mockReturnValue(fakeWatcher.watcher);
    const openingTimeout = OpenAILiveSession.open({
      apiKey: "test-key",
      setup: Promise.resolve(baseSetup),
    });
    const timeoutHandled = openingTimeout.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    const timeoutErr = await timeoutHandled;
    expect(timeoutErr).toBeInstanceOf(LiveSessionError);
    expect(timeoutErr).toMatchObject({
      code: "live_session_timeout",
      transient: true,
    });
    expect(constructedSockets[1]!.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows loopback URLs in OpenAILiveSession while Air-Gap is enabled (parity with xAI and Soniox)", async () => {
    writeAirgapState(tmpHome, true);

    const session = await OpenAILiveSession.open({
      apiKey: "test-key",
      webSocketUrl: "ws://127.0.0.1:18080/v1/live/sessions",
      setup: Promise.resolve(baseSetup),
    });
    expect(constructedSockets).toHaveLength(1);
    expect(constructedSockets[0]!.url).toBe(
      "ws://127.0.0.1:18080/v1/live/sessions",
    );
    expect(watchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const closing = session.close();
    constructedSockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "session.closed" })),
    );
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up XaiLiveSession Air-Gap watcher on toggle, configure timeout, and normal close", async () => {
    // Active session torn down by Air-Gap toggle.
    const active = await XaiLiveSession.open({
      apiKey: "test-key",
      webSocketUrl: "wss://api.x.ai/v1/realtime",
      model: "grok-voice-3.0",
      voice: "carina",
      reasoningEffort: "none",
      ...baseSetup,
    });
    const activeSocket = constructedSockets[0]!;
    expect(vi.getTimerCount()).toBe(1);

    const eventsOutcome = (async () => {
      for await (const _event of active.events()) {
        // Drain until closed.
      }
      return undefined;
    })().catch((error: unknown) => error);

    writeAirgapState(tmpHome, true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await eventsOutcome).toMatchObject({
      code: "airgap_blocked",
      transient: false,
    });
    expect(activeSocket.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Configure timeout cleans up watcher and socket.
    writeAirgapState(tmpHome, false);
    behavior.autoUpdateXai = false;
    fakeWatcher = makeFakeWatcher();
    watchSpy.mockReturnValue(fakeWatcher.watcher);
    const opening = XaiLiveSession.open({
      apiKey: "test-key",
      webSocketUrl: "wss://api.x.ai/v1/realtime",
      model: "grok-voice-3.0",
      voice: "carina",
      reasoningEffort: "none",
      sessionTimeoutMs: 500,
      ...baseSetup,
    });
    const handled = opening.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(await handled).toMatchObject({
      code: "live_session_timeout",
      transient: true,
    });
    expect(constructedSockets[1]!.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Normal close unsubscribes watcher immediately.
    behavior.autoUpdateXai = true;
    fakeWatcher = makeFakeWatcher();
    watchSpy.mockReturnValue(fakeWatcher.watcher);
    const normal = await XaiLiveSession.open({
      apiKey: "test-key",
      webSocketUrl: "wss://api.x.ai/v1/realtime",
      model: "grok-voice-3.0",
      voice: "carina",
      reasoningEffort: "none",
      ...baseSetup,
    });
    expect(vi.getTimerCount()).toBe(1);
    await normal.close();
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
