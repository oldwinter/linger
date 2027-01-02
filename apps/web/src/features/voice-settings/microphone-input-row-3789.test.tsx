import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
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
});
