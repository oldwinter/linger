import { act, cleanup, render } from "@testing-library/react";
import type { LocalAudioTrack } from "livekit-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isVoiceAbortError } from "./microphone-devices";
import type { VoiceControlState } from "./use-voice-control-state";
import { useVoiceDevices } from "./use-voice-devices";
import { deviceStorageKey, readDeviceBinding } from "./voice-control-storage";

const mic0 = { deviceId: "mic-0", groupId: "group-0", label: "USB Mic 0" };
const micA = { deviceId: "mic-a", groupId: "group-a", label: "USB Mic A" };
const micB = { deviceId: "mic-b", groupId: "group-b", label: "USB Mic B" };

function makeState(
  track: LocalAudioTrack | undefined,
  devices = [mic0, micA, micB],
): VoiceControlState {
  const refs = {
    bindingRef: { current: undefined },
    capturePollGenerationRef: { current: 0 },
    captureRef: { current: undefined },
    connectionControllerRef: { current: undefined },
    enablePromiseRef: { current: undefined },
    manuallyDisabledRef: { current: false },
    microphoneMutedRef: { current: false },
    mountedRef: { current: true },
    publisherLeaseRef: { current: undefined },
    roomRef: { current: undefined },
    sessionStartedAtRef: { current: undefined },
    silenceCleanupRef: { current: undefined },
    startPromiseRef: { current: undefined },
    trackRef: { current: track },
  } as unknown as VoiceControlState["refs"];

  return {
    devices,
    refs,
    setAsrFailure: vi.fn(),
    setBoundDevice: vi.fn(),
    setDevices: vi.fn(),
    setListenerStatus: vi.fn(),
    setMicrophoneMutedState: vi.fn(),
    setMicrophoneSilent: vi.fn(),
    setSelectedDeviceId: vi.fn(),
  } as unknown as VoiceControlState;
}

function mountDevices(state: VoiceControlState, observeTrackSilence = vi.fn()) {
  let api!: ReturnType<typeof useVoiceDevices>;
  function Harness() {
    api = useVoiceDevices(
      state,
      "tenant-3789",
      vi.fn(async () => undefined),
      vi.fn(async () => undefined),
      observeTrackSilence,
    );
    return null;
  }
  render(<Harness />);
  return { api, observeTrackSilence };
}

async function expectAbortRejection(promise: Promise<unknown>) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(isVoiceAbortError(caught)).toBe(true);
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("useVoiceDevices.selectDevice rollback, ordering, and track reconciliation (#3789 R3)", () => {
  it("restores committed device on active track when track.setDeviceId rejects", async () => {
    const failQueue = [
      new Error("USB Mic B hardware busy"),
      new Error("USB Mic B unplugged"),
    ];
    const setDeviceId = vi.fn(async (deviceId: string) => {
      if (deviceId === micB.deviceId) {
        throw failQueue.shift() ?? new Error("unexpected");
      }
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const { api, observeTrackSilence } = mountDevices(state);

    // Reject from System default: hardware track restores to "default"; state & storage stay clean.
    await expect(
      api.selectDevice(micB.deviceId, { manual: true }),
    ).rejects.toThrow("USB Mic B hardware busy");
    expect(setDeviceId).toHaveBeenLastCalledWith("default");
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.setBoundDevice).not.toHaveBeenCalled();
    expect(state.setSelectedDeviceId).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(deviceStorageKey("tenant-3789"))).toBe(
      null,
    );
    expect(observeTrackSilence).toHaveBeenCalledTimes(1);

    // Confirm Mic A.
    await act(async () => {
      await api.selectDevice(micA.deviceId, { manual: true });
    });
    expect(state.refs.bindingRef.current).toEqual({ ...micA, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micA, manual: true });
    expect(observeTrackSilence).toHaveBeenCalledTimes(2);

    // Reject switching to Mic B: hardware track restores to Mic A; committed state stays intact.
    await expect(
      api.selectDevice(micB.deviceId, { manual: true }),
    ).rejects.toThrow("USB Mic B unplugged");
    expect(setDeviceId).toHaveBeenLastCalledWith(micA.deviceId);
    expect(state.refs.bindingRef.current).toEqual({ ...micA, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micA, manual: true });
    expect(state.setBoundDevice).toHaveBeenCalledTimes(1);
    expect(state.setSelectedDeviceId).toHaveBeenCalledTimes(1);
    expect(observeTrackSilence).toHaveBeenCalledTimes(3);
  });

  it("Path 1: commits Mic B when devicechange refreshes Mic A binding object while setDeviceId is pending", async () => {
    let resolveMicB!: () => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micB.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicB = resolve;
        });
      }
      return Promise.resolve();
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const initialBinding = { ...micA, manual: true };
    state.refs.bindingRef.current = initialBinding;
    const { api, observeTrackSilence } = mountDevices(state);

    const pendingB = api.selectDevice(micB.deviceId, { manual: true });

    // Simulate useVoiceDeviceChange constructing a fresh object for the same bound Mic A.
    const refreshedBinding = { ...micA, manual: true };
    expect(refreshedBinding).not.toBe(initialBinding);
    state.refs.bindingRef.current = refreshedBinding;

    await act(async () => {
      resolveMicB();
      await pendingB;
    });

    expect(state.refs.bindingRef.current).toEqual({ ...micB, manual: true });
    expect(state.setBoundDevice).toHaveBeenCalledWith({
      ...micB,
      manual: true,
    });
    expect(state.setSelectedDeviceId).toHaveBeenCalledWith(micB.deviceId);
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micB, manual: true });
    expect(observeTrackSilence).toHaveBeenCalledExactlyOnceWith(track);
    expect(setDeviceId).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "System default",
      initial: undefined,
      expectedDeviceId: "default",
    },
    {
      label: "pre-bound Mic 0",
      initial: mic0,
      expectedDeviceId: mic0.deviceId,
    },
  ])(
    "Path 2A ($label): late stale Mic A resolution after Mic B rejection restores committed track and aborts",
    async ({ initial, expectedDeviceId }) => {
      let resolveMicA!: () => void;
      let rejectMicB!: (error: Error) => void;
      const setDeviceId = vi.fn((deviceId: string) => {
        if (deviceId === micA.deviceId) {
          return new Promise<void>((resolve) => {
            resolveMicA = resolve;
          });
        }
        if (deviceId === micB.deviceId) {
          return new Promise<void>((_, reject) => {
            rejectMicB = reject;
          });
        }
        return Promise.resolve();
      });
      const track = { setDeviceId } as unknown as LocalAudioTrack;
      const state = makeState(track);
      const { api } = mountDevices(state);

      if (initial) {
        await act(async () => {
          await api.selectDevice(initial.deviceId, { manual: true });
        });
        setDeviceId.mockClear();
        (state.setBoundDevice as ReturnType<typeof vi.fn>).mockClear();
        (state.setSelectedDeviceId as ReturnType<typeof vi.fn>).mockClear();
      }

      const pendingA = api.selectDevice(micA.deviceId, { manual: true });
      const pendingB = api.selectDevice(micB.deviceId, { manual: true });

      rejectMicB(new Error("Mic B failed"));
      await expect(pendingB).rejects.toThrow("Mic B failed");
      expect(setDeviceId).toHaveBeenLastCalledWith(expectedDeviceId);

      // Late resolution of superseded Mic A must restore committed device and reject with AbortError.
      resolveMicA();
      await expectAbortRejection(pendingA);

      expect(setDeviceId).toHaveBeenLastCalledWith(expectedDeviceId);
      expect(state.refs.bindingRef.current).toEqual(
        initial ? { ...initial, manual: true } : undefined,
      );
      expect(readDeviceBinding("tenant-3789")).toEqual(
        initial ? { ...initial, manual: true } : undefined,
      );
      expect(state.setBoundDevice).not.toHaveBeenCalled();
      expect(state.setSelectedDeviceId).not.toHaveBeenCalled();
    },
  );

  it("Path 2B: late stale Mic A resolution after Mic B succeeds restores Mic B on active track and aborts", async () => {
    let resolveMicA!: () => void;
    let resolveMicB!: () => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micA.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicA = resolve;
        });
      }
      if (deviceId === micB.deviceId && setDeviceId.mock.calls.length === 2) {
        return new Promise<void>((resolve) => {
          resolveMicB = resolve;
        });
      }
      return Promise.resolve();
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const { api } = mountDevices(state);

    const pendingA = api.selectDevice(micA.deviceId, { manual: true });
    const pendingB = api.selectDevice(micB.deviceId, { manual: true });

    await act(async () => {
      resolveMicB();
      await pendingB;
    });
    expect(state.refs.bindingRef.current).toEqual({ ...micB, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micB, manual: true });

    resolveMicA();
    await expectAbortRejection(pendingA);

    expect(setDeviceId).toHaveBeenLastCalledWith(micB.deviceId);
    expect(setDeviceId).toHaveBeenCalledTimes(3);
    expect(state.refs.bindingRef.current).toEqual({ ...micB, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micB, manual: true });
    expect(state.setBoundDevice).toHaveBeenCalledTimes(1);
    expect(state.setBoundDevice).toHaveBeenLastCalledWith({
      ...micB,
      manual: true,
    });
  });

  it("Path 2C: early stale Mic A resolution skips premature restore while Mic B is in flight, then Mic B rejection restores committed device", async () => {
    let resolveMicA!: () => void;
    let rejectMicB!: (error: Error) => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micA.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicA = resolve;
        });
      }
      if (deviceId === micB.deviceId) {
        return new Promise<void>((_, reject) => {
          rejectMicB = reject;
        });
      }
      return Promise.resolve();
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const { api } = mountDevices(state);

    const pendingA = api.selectDevice(micA.deviceId, { manual: true });
    const pendingB = api.selectDevice(micB.deviceId, { manual: true });

    // Mic A settles while Mic B is still in flight: no premature restore.
    resolveMicA();
    await expectAbortRejection(pendingA);
    expect(setDeviceId.mock.calls.map(([id]) => id)).toEqual([
      micA.deviceId,
      micB.deviceId,
    ]);

    // Mic B then fails: restores committed System default.
    rejectMicB(new Error("Mic B failed second"));
    await expect(pendingB).rejects.toThrow("Mic B failed second");
    expect(setDeviceId.mock.calls.map(([id]) => id)).toEqual([
      micA.deviceId,
      micB.deviceId,
      "default",
    ]);
    expect(state.refs.bindingRef.current).toBeUndefined();
  });

  it("Path 2D: external clearDeviceBinding during setDeviceId restores hardware track to default and aborts", async () => {
    let resolveMicB!: () => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micB.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicB = resolve;
        });
      }
      return Promise.resolve();
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    state.refs.bindingRef.current = { ...micA, manual: true };
    const { api } = mountDevices(state);

    const pendingB = api.selectDevice(micB.deviceId, { manual: true });

    // Simulate external clearDeviceBinding clearing bindingRef while setDeviceId is pending.
    state.refs.bindingRef.current = undefined;

    resolveMicB();
    await expectAbortRejection(pendingB);

    expect(setDeviceId.mock.calls.map(([id]) => id)).toEqual([
      micB.deviceId,
      "default",
    ]);
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.setBoundDevice).not.toHaveBeenCalled();
    expect(state.setSelectedDeviceId).not.toHaveBeenCalled();
    expect(readDeviceBinding("tenant-3789")).toBeUndefined();
  });
});
