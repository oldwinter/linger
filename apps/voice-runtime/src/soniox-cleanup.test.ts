import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { initializeLogger } from "@livekit/agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setVoiceAirgapEnvOverrideForTest } from "./airgap.js";
import type { ASRProvider, ASRStream } from "./asr.js";
import { VoiceTrackWorker, withTimeout } from "./livekit-worker.js";
import { SonioxASRProvider, SonioxASRStream } from "./soniox.js";
import { VoiceFailure } from "./voice-failure.js";

initializeLogger({ pretty: false, level: "silent" });

const { behavior, sockets, MockSonioxSocket } = await vi.hoisted(async () => {
  const { EventEmitter: EE } = await import("node:events");
  interface HoistedSonioxBehavior {
    autoOpen: boolean;
    sendMode: "ok" | "sync_throw" | "async_error" | "hang";
  }
  const hoistedBehavior: HoistedSonioxBehavior = {
    autoOpen: false,
    sendMode: "ok",
  };
  const hoistedSockets: HoistedMockSonioxSocket[] = [];

  class HoistedMockSonioxSocket extends EE {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly url: string;
    readonly options: unknown;
    readyState = HoistedMockSonioxSocket.CONNECTING;
    terminateCalls = 0;
    closeCalls = 0;
    sendCalls = 0;

    constructor(url: string | URL, options?: unknown) {
      super();
      this.url = String(url);
      this.options = options;
      hoistedSockets.push(this);
      if (hoistedBehavior.autoOpen) {
        queueMicrotask(() => {
          if (this.readyState !== HoistedMockSonioxSocket.CONNECTING) return;
          this.readyState = HoistedMockSonioxSocket.OPEN;
          this.emit("open");
        });
      }
    }

    send(_payload: string | Buffer, cb?: (error?: Error) => void): void {
      this.sendCalls += 1;
      if (hoistedBehavior.sendMode === "sync_throw") {
        throw new Error("EPIPE sync config write failed");
      }
      if (hoistedBehavior.sendMode === "async_error") {
        queueMicrotask(() => cb?.(new Error("async config write failed")));
        return;
      }
      if (hoistedBehavior.sendMode === "hang") {
        return;
      }
      queueMicrotask(() => cb?.());
    }

    ping(): void {}

    close(): void {
      this.closeCalls += 1;
      this.readyState = HoistedMockSonioxSocket.CLOSED;
    }

    terminate(): void {
      this.terminateCalls += 1;
      this.readyState = HoistedMockSonioxSocket.CLOSED;
    }
  }

  return {
    behavior: hoistedBehavior,
    sockets: hoistedSockets,
    MockSonioxSocket: HoistedMockSonioxSocket,
  };
});

vi.mock("ws", () => ({
  default: MockSonioxSocket,
  WebSocket: MockSonioxSocket,
}));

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

function makeConsumeHarness(provider: ASRProvider) {
  const client = {
    claimMediaEpoch: vi.fn(async () => 1),
    reportObservation: vi.fn(async () => ({
      accepted: true,
      voice_session_status: "active",
    })),
  };
  const setAttributes = vi.fn(async () => undefined);
  const input = {
    waitForFirstFrame: vi.fn(async () => undefined),
    takeDroppedSamples: vi.fn(() => 0),
    discardRetained: vi.fn(),
    oldestRetainedAtMs: vi.fn(() => Date.now()),
    firstFrameAtMs: vi.fn(() => Date.now()),
    next: vi.fn(async () => undefined),
    stop: vi.fn(),
  };
  const worker = new VoiceTrackWorker(client as never, provider);
  const controller = new AbortController();
  const runConsume = () =>
    (
      worker as unknown as {
        consume(...args: unknown[]): Promise<void>;
      }
    ).consume(
      { room: { localParticipant: { setAttributes } } },
      "voice_session_timeout_cleanup",
      { sid: "mic-track" },
      input,
      { attributes: { "linger.voice_generation": "1" } },
      controller.signal,
      { input, controller, track: { sid: "mic-track" }, commits: [] },
    );
  return { runConsume, setAttributes };
}

describe("SonioxASRStream and livekit-worker connect/timeout cleanup", () => {
  let tmpHome = "";
  let fakeWatcher: ReturnType<typeof makeFakeWatcher>;
  let watchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    behavior.autoOpen = false;
    behavior.sendMode = "ok";
    tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-soniox-cleanup-test-"),
    );
    fs.writeFileSync(
      path.join(tmpHome, "airgap-state.json"),
      JSON.stringify({ version: 1, enabled: false, source: "test" }),
    );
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

  it("cleans up 5s interval, 15s timeout, 4s write timer, Air-Gap watcher, and socket when ws.send throws synchronously", async () => {
    behavior.autoOpen = true;
    behavior.sendMode = "sync_throw";

    await expect(
      SonioxASRStream.connect(
        { apiKey: "test-key", model: "stt-rt-v6" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("EPIPE sync config write failed");

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sendCalls).toBe(1);
    expect(sockets[0]!.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up all timers, Air-Gap watcher, and socket when ws.send reports an async error", async () => {
    behavior.autoOpen = true;
    behavior.sendMode = "async_error";

    await expect(
      SonioxASRStream.connect(
        { apiKey: "test-key", model: "stt-rt-v6" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("async config write failed");

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tears down socket, 5s interval, 15s timeout, and Air-Gap watcher when withTimeout expires before connect settles, even with late open/error/close", async () => {
    const provider = new SonioxASRProvider({
      apiKey: "test-key",
      model: "stt-rt-v6",
    });
    const { runConsume } = makeConsumeHarness(provider);

    const consumeOutcome = runConsume().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    // Active timers during pending connect: 5s withTimeout, 5s heartbeat, 15s response, 1s airgap poll.
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(4);

    await vi.advanceTimersByTimeAsync(5_000);
    const error = await consumeOutcome;
    expect(error).toBeInstanceOf(VoiceFailure);
    expect(error).toMatchObject({ code: "asr_connect_timeout" });

    const socket = sockets[0]!;
    expect(socket.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Late socket events after timeout and teardown must not re-arm timers or throw.
    socket.readyState = MockSonioxSocket.OPEN;
    socket.emit("open");
    socket.emit("error", new Error("late socket error"));
    socket.emit("close");
    await Promise.resolve();

    expect(socket.sendCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears pending config-write timer and stream timers when withTimeout expires mid-write", async () => {
    behavior.autoOpen = false;
    behavior.sendMode = "hang";
    const provider = new SonioxASRProvider({
      apiKey: "test-key",
      model: "stt-rt-v6",
    });
    const { runConsume } = makeConsumeHarness(provider);

    const consumeOutcome = runConsume().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    // Open at t=2s so the 4s write deadline (t=6s) sits past the 5s connect withTimeout.
    socket.readyState = MockSonioxSocket.OPEN;
    socket.emit("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sendCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    const error = await consumeOutcome;
    expect(error).toBeInstanceOf(VoiceFailure);
    expect(error).toMatchObject({ code: "asr_connect_timeout" });
    expect(socket.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports asr_write_timeout and cleans up all timers when config write stalls for 4 s", async () => {
    behavior.autoOpen = true;
    behavior.sendMode = "hang";

    const connecting = SonioxASRStream.connect(
      { apiKey: "test-key", model: "stt-rt-v6" },
      new AbortController().signal,
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_000);
    const error = await connecting;
    expect(error).toBeInstanceOf(VoiceFailure);
    expect(error).toMatchObject({ code: "asr_write_timeout" });
    expect(sockets[0]!.terminateCalls).toBe(1);
    expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes a late-resolving ASRStream in VoiceTrackWorker.consume when a provider ignores AbortSignal", async () => {
    let resolveLate!: (stream: ASRStream) => void;
    const lateClose = vi.fn(async () => undefined);
    const lateStream: ASRStream = {
      sendPCM: async () => undefined,
      finish: async () => undefined,
      close: lateClose,
      async *events() {
        // Empty stream.
      },
    };
    const ignoringProvider: ASRProvider = {
      open: () =>
        new Promise<ASRStream>((resolve) => {
          resolveLate = resolve;
        }),
    };
    const { runConsume } = makeConsumeHarness(ignoringProvider);

    const consumeOutcome = runConsume().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const error = await consumeOutcome;
    expect(error).toMatchObject({ code: "asr_connect_timeout" });
    expect(vi.getTimerCount()).toBe(0);

    resolveLate(lateStream);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateClose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears withTimeout handle on normal resolution, normal rejection, and suppresses post-timeout rejection leaks", async () => {
    await expect(
      withTimeout(Promise.resolve("ok"), 5_000, "timed out"),
    ).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);

    const failure = new Error("immediate failure");
    await expect(
      withTimeout(Promise.reject(failure), 5_000, "timed out"),
    ).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);

    let rejectLate!: (error: Error) => void;
    const delayed = new Promise<string>((_resolve, reject) => {
      rejectLate = reject;
    });
    const timedOut = withTimeout(
      delayed,
      1_000,
      "timed out",
      "asr_connect_timeout",
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await timedOut).toMatchObject({ code: "asr_connect_timeout" });
    expect(vi.getTimerCount()).toBe(0);

    // Late rejection after timeout must not escape as unhandledRejection.
    rejectLate(new Error("late failure"));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
