import { EventEmitter } from "node:events";

import { initializeLogger, type JobContext } from "@livekit/agents";
import { RoomEvent } from "@livekit/rtc-node";
import type { TeamHubVoiceRuntimeClient } from "@linger/wire-contracts/teamhub-internal/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaptureRecorder } from "./capture-recorder.js";
import { runCaptureRecorder } from "./recorder-agent.js";

initializeLogger({ pretty: false, level: "silent" });

function fakeClient(): TeamHubVoiceRuntimeClient {
  return {
    putMediaObject: vi.fn(async () => undefined),
    reportRecording: vi.fn(async () => undefined),
  } as unknown as TeamHubVoiceRuntimeClient;
}

function makeRoomEmitter() {
  return Object.assign(new EventEmitter(), {
    metadata: undefined as string | undefined,
    remoteParticipants: new Map<string, { identity: string }>(),
  });
}

describe("recorder-agent and CaptureRecorder timer cleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("closes CaptureRecorder, detaches room listeners, propagates error, and leaves zero timers when ctx.connect rejects", async () => {
    const closeSpy = vi.spyOn(CaptureRecorder.prototype, "close");
    const room = makeRoomEmitter();
    const connectError = new Error("livekit connect failed");
    const ctx = {
      job: { room: { name: "voice-voice_session_fail_connect" } },
      room,
      connect: vi.fn(async () => {
        throw connectError;
      }),
      addShutdownCallback: vi.fn(),
      shutdown: vi.fn(),
    } as unknown as JobContext;

    await expect(runCaptureRecorder(ctx, fakeClient())).rejects.toBe(
      connectError,
    );

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(room.listenerCount(RoomEvent.RoomMetadataChanged)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears both idleTimer and CaptureRecorder watchdog if post-connect setup fails", async () => {
    const closeSpy = vi.spyOn(CaptureRecorder.prototype, "close");
    const room = makeRoomEmitter();
    const setupError = new Error("shutdown callback registration failed");
    const ctx = {
      job: { room: { name: "voice-voice_session_fail_setup" } },
      room,
      connect: vi.fn(async () => undefined),
      addShutdownCallback: vi.fn(() => {
        throw setupError;
      }),
      shutdown: vi.fn(),
    } as unknown as JobContext;

    await expect(runCaptureRecorder(ctx, fakeClient())).rejects.toBe(
      setupError,
    );

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(room.listenerCount(RoomEvent.RoomMetadataChanged)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("calls .unref() on the 500 ms watchdog interval and keeps close() idempotent", async () => {
    const originalSetInterval = globalThis.setInterval;
    const unrefCalls: number[] = [];
    const intervals: number[] = [];
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      intervals.push(ms ?? 0);
      const handle = originalSetInterval(callback, ms, ...args);
      const originalUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCalls.push(ms ?? 0);
        return originalUnref ? originalUnref() : handle;
      };
      return handle;
    }) as typeof globalThis.setInterval);

    const recorder = new CaptureRecorder({ client: fakeClient() });
    expect(intervals).toEqual([500]);
    expect(unrefCalls).toEqual([500]);
    expect(vi.getTimerCount()).toBe(1);

    await Promise.all([recorder.close(), recorder.close()]);
    await recorder.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up watchdog, idleTimer, and listeners when shutdown callback runs", async () => {
    let shutdownCallback: (() => Promise<void>) | undefined;
    const room = makeRoomEmitter();
    const ctx = {
      job: { room: { name: "voice-voice_session_clean_shutdown" } },
      room,
      connect: vi.fn(async () => undefined),
      addShutdownCallback: vi.fn((cb: () => Promise<void>) => {
        shutdownCallback = cb;
      }),
      shutdown: vi.fn(),
    } as unknown as JobContext;

    await runCaptureRecorder(ctx, fakeClient());
    // Watchdog (500 ms) + publisher idle check (1000 ms).
    expect(vi.getTimerCount()).toBe(2);
    expect(room.listenerCount(RoomEvent.RoomMetadataChanged)).toBe(1);
    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(1);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(1);

    await shutdownCallback?.();
    expect(room.listenerCount(RoomEvent.RoomMetadataChanged)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
