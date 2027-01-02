import { act, cleanup, render } from "@testing-library/react";
import type { LocalAudioTrack } from "livekit-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VoiceControlState } from "./use-voice-control-state";
import { useVoiceDevices } from "./use-voice-devices";
import { deviceStorageKey, readDeviceBinding } from "./voice-control-storage";

const micA = {
  deviceId: "mic-a",
  groupId: "group-a",
  label: "USB Mic A",
};

const micB = {
  deviceId: "mic-b",
  groupId: "group-b",
  label: "USB Mic B",
};

function makeState(track: LocalAudioTrack | undefined): VoiceControlState {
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
    devices: [micA, micB],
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

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("useVoiceDevices.selectDevice rollback and ordering (#3789 R2)", () => {
  it("preserves System default and prior confirmed mic when active track.setDeviceId rejects", async () => {
    const setDeviceId = vi
      .fn<(deviceId: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("USB Mic B hardware busy"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("USB Mic B unplugged"));
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const { api, observeTrackSilence } = mountDevices(state);

    // Reject from System default: bindingRef, setters, and localStorage stay clean.
    await expect(
      api.selectDevice(micB.deviceId, { manual: true }),
    ).rejects.toThrow("USB Mic B hardware busy");
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.setBoundDevice).not.toHaveBeenCalled();
    expect(state.setSelectedDeviceId).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(deviceStorageKey("tenant-3789"))).toBe(
      null,
    );
    expect(observeTrackSilence).not.toHaveBeenCalled();

    // Confirm Mic A.
    await act(async () => {
      await api.selectDevice(micA.deviceId, { manual: true });
    });
    expect(state.refs.bindingRef.current).toEqual({ ...micA, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micA, manual: true });
    expect(observeTrackSilence).toHaveBeenCalledTimes(1);

    // Reject switching to Mic B: confirmed Mic A and localStorage stay intact.
    await expect(
      api.selectDevice(micB.deviceId, { manual: true }),
    ).rejects.toThrow("USB Mic B unplugged");
    expect(state.refs.bindingRef.current).toEqual({ ...micA, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micA, manual: true });
    expect(state.setBoundDevice).toHaveBeenCalledTimes(1);
    expect(state.setSelectedDeviceId).toHaveBeenCalledTimes(1);
    expect(observeTrackSilence).toHaveBeenCalledTimes(1);
  });

  it("ignores stale Mic A resolution when Mic B rejects or succeeds after it", async () => {
    let resolveMicA!: () => void;
    let rejectMicB!: (error: Error) => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micA.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicA = resolve;
        });
      }
      return new Promise<void>((_, reject) => {
        rejectMicB = reject;
      });
    });
    const track = { setDeviceId } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const { api } = mountDevices(state);

    const pendingA = api.selectDevice(micA.deviceId, { manual: true });
    const pendingB = api.selectDevice(micB.deviceId, { manual: true });

    rejectMicB(new Error("Mic B failed"));
    await expect(pendingB).rejects.toThrow("Mic B failed");
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(readDeviceBinding("tenant-3789")).toBeUndefined();

    // Late resolution of stale Mic A must not clobber state or localStorage.
    resolveMicA();
    await expect(pendingA).resolves.toBeUndefined();
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(readDeviceBinding("tenant-3789")).toBeUndefined();
  });

  it("keeps newer Mic B confirmed when slower Mic A settles late (resolve or reject)", async () => {
    let resolveMicA!: () => void;
    let resolveMicB!: () => void;
    const setDeviceId = vi.fn((deviceId: string) => {
      if (deviceId === micA.deviceId) {
        return new Promise<void>((resolve) => {
          resolveMicA = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        resolveMicB = resolve;
      });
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

    await act(async () => {
      resolveMicA();
      await pendingA;
    });
    expect(state.refs.bindingRef.current).toEqual({ ...micB, manual: true });
    expect(readDeviceBinding("tenant-3789")).toEqual({ ...micB, manual: true });
    expect(state.setBoundDevice).toHaveBeenCalledTimes(1);
    expect(state.setBoundDevice).toHaveBeenLastCalledWith({
      ...micB,
      manual: true,
    });
  });
});
