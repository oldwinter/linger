import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
import { deviceStorageKey } from "@/features/rooms/voice-control/voice-control-storage";
import { defineGlobalProperty } from "@/test/global-properties";

import { MicrophoneInputRow } from "./microphone-input-row";

function makeVoiceControl(
  overrides: Partial<VoiceControlContextValue> = {},
): VoiceControlContextValue {
  return {
    acquireComposerMicrophone: vi.fn(async () => async () => undefined),
    boundDevice: undefined,
    captureSyncStatus: "idle",
    captureState: { status: "idle" },
    composerMicrophoneActive: false,
    connectDevice: vi.fn(async () => undefined),
    devices: [
      { deviceId: "mic-a", groupId: "g-a", label: "USB Mic A" },
      { deviceId: "mic-b", groupId: "g-b", label: "USB Mic B" },
    ],
    discoverDevices: vi.fn(async () => []),
    disconnectDevice: vi.fn(async () => undefined),
    disable: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined),
    leavePage: vi.fn(async () => undefined),
    listenerStatus: "listening",
    selectedDeviceId: "",
    microphoneMuted: false,
    setMicrophoneMuted: vi.fn(async () => undefined),
    selectDevice: vi.fn(async () => undefined),
    startCapture: vi.fn(async () => undefined),
    startNewCapture: vi.fn(async () => undefined),
    stopCapture: vi.fn(async () => undefined),
    targetAgentName: "Another Me",
    transcriptItems: [],
    transcriptStatus: "idle",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("P2-2: MicrophoneInputRow selection ordering, rollback, and unmount guards", () => {
  it("ignores stale Mic A rejection after newer Mic B selection succeeds", async () => {
    let rejectMicA!: (reason?: unknown) => void;
    let resolveMicB!: () => void;
    const selectDevice = vi.fn((deviceId: string) => {
      if (deviceId === "mic-a") {
        return new Promise<void>((_, reject) => {
          rejectMicA = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveMicB = resolve;
      });
    });

    const voiceControl = makeVoiceControl({ selectDevice });
    render(
      <StrictMode>
        <VoiceControlContext value={voiceControl}>
          <MicrophoneInputRow tenantId="tenant-3789" />
        </VoiceControlContext>
      </StrictMode>,
    );

    const combobox = screen.getByRole("combobox");
    // Select Mic A (stays pending).
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic A" }));
    expect(selectDevice).toHaveBeenCalledWith("mic-a", { manual: true });

    // Before Mic A settles, select Mic B and let it succeed.
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    expect(selectDevice).toHaveBeenCalledWith("mic-b", { manual: true });

    await act(async () => {
      resolveMicB();
    });
    await waitFor(() => expect(combobox).toHaveTextContent("USB Mic B"));

    // Late rejection from stale Mic A must NOT clobber Mic B or display stale error.
    await act(async () => {
      rejectMicA(new Error("USB Mic A disconnected"));
    });
    expect(combobox).toHaveTextContent("USB Mic B");
    expect(screen.queryByText(/USB Mic A disconnected/i)).toBeNull();
  });

  it("does not commit storedDeviceId when selectDevice rejects", async () => {
    const selectDevice = vi.fn(async () => {
      throw new Error("Hardware unavailable");
    });
    const voiceControl = makeVoiceControl({ selectDevice });
    render(
      <StrictMode>
        <VoiceControlContext value={voiceControl}>
          <MicrophoneInputRow tenantId="tenant-3789" />
        </VoiceControlContext>
      </StrictMode>,
    );

    const combobox = screen.getByRole("combobox");
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic A" }));

    expect(await screen.findByText(/Hardware unavailable/i)).toBeVisible();
    expect(combobox).not.toHaveTextContent("USB Mic A");
  });

  it("guards refreshDeviceList against stale resolutions and post-unmount updates", async () => {
    let resolveFirst!: (devices: MediaDeviceInfo[]) => void;
    let calls = 0;
    const enumerateDevices = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<MediaDeviceInfo[]>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve([
        {
          deviceId: "fresh-mic",
          groupId: "g-1",
          kind: "audioinput",
          label: "Fresh Studio Mic",
          toJSON: () => ({}),
        },
      ]);
    });

    const listeners = new Set<() => void>();
    defineGlobalProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices,
        addEventListener: vi.fn((_event: string, fn: () => void) => {
          listeners.add(fn);
        }),
        removeEventListener: vi.fn((_event: string, fn: () => void) => {
          listeners.delete(fn);
        }),
      },
    });

    const view = render(
      <StrictMode>
        <MicrophoneInputRow tenantId="tenant-3789" />
      </StrictMode>,
    );

    // Trigger a newer devicechange refresh before the first enumerateDevices settles.
    await act(async () => {
      for (const listener of listeners) listener();
    });

    // Unmount before the stale first call resolves; must not throw or leak state updates.
    view.unmount();
    await act(async () => {
      resolveFirst([
        {
          deviceId: "stale-mic",
          groupId: "g-0",
          kind: "audioinput",
          label: "Stale Mic",
          toJSON: () => ({}),
        },
      ]);
    });
    expect(enumerateDevices).toHaveBeenCalled();
  });

  it("rolls back optimistic provider state and localStorage across concurrent rejections", async () => {
    const tenantId = "tenant-3789";
    const key = deviceStorageKey(tenantId);
    const devices = [
      { deviceId: "mic-a", groupId: "g-a", label: "USB Mic A" },
      { deviceId: "mic-b", groupId: "g-b", label: "USB Mic B" },
    ];
    let rejectMicA!: (reason?: unknown) => void;
    let rejectMicB!: (reason?: unknown) => void;
    let shouldSucceedNext = false;

    function DirtyProviderHarness() {
      const [boundDevice, setBoundDevice] =
        useState<VoiceControlContextValue["boundDevice"]>(undefined);
      const [selectedDeviceId, setSelectedDeviceId] = useState("");
      const voiceControl = makeVoiceControl({
        boundDevice,
        devices,
        selectedDeviceId,
        selectDevice: (deviceId: string) => {
          const chosen = devices.find((item) => item.deviceId === deviceId)!;
          // Simulate a dirty provider mutating context and localStorage before track switch settles.
          setBoundDevice(chosen);
          setSelectedDeviceId(chosen.deviceId);
          window.localStorage.setItem(
            key,
            JSON.stringify({ ...chosen, manual: true }),
          );
          if (shouldSucceedNext) {
            return Promise.resolve();
          }
          return new Promise<void>((_, reject) => {
            if (deviceId === "mic-a") rejectMicA = reject;
            else rejectMicB = reject;
          });
        },
      });
      return (
        <StrictMode>
          <VoiceControlContext value={voiceControl}>
            <MicrophoneInputRow tenantId={tenantId} />
          </VoiceControlContext>
        </StrictMode>
      );
    }

    render(<DirtyProviderHarness />);
    const combobox = screen.getByRole("combobox");
    expect(combobox).toHaveTextContent("System default");

    // System default -> Mic A pending -> Mic B mutates & rejects -> Mic A late rejects.
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic A" }));
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));

    await act(async () => {
      rejectMicB(new Error("USB Mic B failed"));
    });
    expect(await screen.findByText(/USB Mic B failed/i)).toBeVisible();
    expect(combobox).toHaveTextContent("System default");
    expect(window.localStorage.getItem(key)).toBeNull();

    await act(async () => {
      rejectMicA(new Error("USB Mic A stale failure"));
    });
    expect(combobox).toHaveTextContent("System default");
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(screen.queryByText(/USB Mic A stale failure/i)).toBeNull();

    // Confirm Mic A, then verify Mic B mutating & rejecting restores confirmed Mic A.
    shouldSucceedNext = true;
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic A" }));
    await waitFor(() => expect(combobox).toHaveTextContent("USB Mic A"));
    const confirmedRaw = window.localStorage.getItem(key);
    expect(confirmedRaw).toContain("mic-a");

    shouldSucceedNext = false;
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    await act(async () => {
      rejectMicB(new Error("Mic B hardware error"));
    });
    expect(await screen.findByText(/Mic B hardware error/i)).toBeVisible();
    expect(combobox).toHaveTextContent("USB Mic A");
    expect(window.localStorage.getItem(key)).toBe(confirmedRaw);
  });

  it("ignores AbortError without committing uncommitted device or rendering an error banner", async () => {
    const tenantId = "tenant-3789";
    const key = deviceStorageKey(tenantId);
    const micA = { deviceId: "mic-a", groupId: "g-a", label: "USB Mic A" };
    const micB = { deviceId: "mic-b", groupId: "g-b", label: "USB Mic B" };
    const confirmedRaw = JSON.stringify({ ...micA, manual: true });
    window.localStorage.setItem(key, confirmedRaw);

    let mode: "abort-keep" | "abort-clear" | "fail" = "abort-keep";
    function AbortHarness() {
      const [boundDevice, setBoundDevice] =
        useState<VoiceControlContextValue["boundDevice"]>(micA);
      const [selectedDeviceId, setSelectedDeviceId] = useState(micA.deviceId);
      const voiceControl = makeVoiceControl({
        boundDevice,
        devices: [micA, micB],
        selectedDeviceId,
        selectDevice: async () => {
          if (mode === "abort-keep") {
            const abort = new Error("Microphone selection superseded");
            abort.name = "AbortError";
            throw abort;
          }
          if (mode === "abort-clear") {
            window.localStorage.removeItem(key);
            setBoundDevice(undefined);
            setSelectedDeviceId("");
            const abort = new Error("Microphone selection superseded");
            abort.name = "AbortError";
            throw abort;
          }
          throw new Error("Mic B hardware busy");
        },
      });
      return (
        <StrictMode>
          <VoiceControlContext value={voiceControl}>
            <MicrophoneInputRow tenantId={tenantId} />
          </VoiceControlContext>
        </StrictMode>
      );
    }

    render(<AbortHarness />);
    const combobox = screen.getByRole("combobox");
    expect(combobox).toHaveTextContent("USB Mic A");

    // 1) Superseded externally (e.g. disable/discoverDevices) while Mic A stays committed:
    //    must NOT drift to Mic B and must NOT render an error banner.
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    await waitFor(() => expect(combobox).toHaveTextContent("USB Mic A"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/interrupted/i)).toBeNull();
    expect(window.localStorage.getItem(key)).toBe(confirmedRaw);

    // 2) Subsequent real hardware error still rolls back to committed Mic A (proving
    //    lastConfirmedRef never drifted to uncommitted Mic B).
    mode = "fail";
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    expect(await screen.findByText(/Mic B hardware busy/i)).toBeVisible();
    expect(combobox).toHaveTextContent("USB Mic A");
    expect(window.localStorage.getItem(key)).toBe(confirmedRaw);

    // 3) External clearDeviceBinding supersedes selection: syncs back to System default
    //    with no error banner, and a later hardware failure rolls back to System default.
    mode = "abort-clear";
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    await waitFor(() => expect(combobox).toHaveTextContent("System default"));
    expect(screen.queryByText(/Mic B hardware busy/i)).toBeNull();
    expect(screen.queryByText(/interrupted/i)).toBeNull();
    expect(window.localStorage.getItem(key)).toBeNull();

    mode = "fail";
    fireEvent.click(combobox);
    fireEvent.click(await screen.findByRole("option", { name: "USB Mic B" }));
    expect(await screen.findByText(/Mic B hardware busy/i)).toBeVisible();
    expect(combobox).toHaveTextContent("System default");
    expect(window.localStorage.getItem(key)).toBeNull();
  });
});
